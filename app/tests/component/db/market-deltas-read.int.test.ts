// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for the market-delta read capability (story.5031 S3, task.1791071020).
 *
 * Purpose: the SQL of `poly.account.market-deltas.v1` against real RLS and real aggregates, through
 *   `executeAccountRead` (the one executor), and its client `poly.market-delta@2` as `node-ai`.
 * Invariants proven:
 *   - OWNER_AND_AGENT_SEE_THE_SAME_ROWS; a stranger and a cross-tenant owner get the non-disclosing denial.
 *   - AGGREGATES_ARE_OVER_EVERY_ROW: histogram, median, both shares and follow rate equal an independent
 *     recomputation over all seeded rows, not over a page; the sign of the gap changes nothing.
 *   - KEYSET_PAGING: both sorts page without a gap or a duplicate, through equal |gap| and the null tail.
 *   - METRIC_READS_NEED_A_GRANT: without a `node-ai` grant the reader is authority_unavailable; with one it
 *     returns the capability's own aggregate.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import {
	polyMarketDeltaRows,
	polyMarketDeltaRuns,
	polyMarketResolutions,
	polyPublicPositionLegs,
} from "@cogni/db-schema/market-delta";
import {
	type PolyAccountMarketDeltasResponse,
	polyAccountReadMarketDeltasOperation,
} from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	createNodeAiMarketDeltaReader,
	NODE_AI_PRINCIPAL_ID,
} from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	classifyMarketDeltasError,
	executeAccountRead,
	marketDeltasAccountReadHandler,
} from "@/features/capability-plane";
import {
	billingAccounts,
	polyWalletConnections,
	users,
} from "@/shared/db/schema";

const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const STRANGER = randomUUID();
const DELEGATE = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
const WALLET_A = hex40();
const WALLET_B = hex40();
const TARGET_1 = hex40();
const TARGET_2 = hex40();
const RUN_A = randomUUID();
const RUN_TARGET_1 = randomUUID();
const OLD_WALLET = hex40();
const RUN_B = randomUUID();
const RUN_TARGET_B = randomUUID();
const tag = randomUUID().slice(0, 8);

/** |gap| of the comparable markets of TARGET_1 inside the 1W window. Ties and bin edges on purpose. */
const GAPS = [
	0.5, 0.9, 1, 2, 3, 4.99, 5, 7, 9.99, 10, 10, 10.01, 15, 20, 24.99, 25, 30,
	49.99, 50, 60, 99.99, 100, 150, 250, 400,
];
const UNENTERED = 3;
const EDGES = [1, 5, 10, 25, 50, 100];

const markets = {
	entered: GAPS.map((_, i) => `md-${tag}-e${String(i).padStart(2, "0")}`),
	unentered: Array.from({ length: UNENTERED }, (_, i) => `md-${tag}-u${i}`),
	old: `md-${tag}-old`,
	other: `md-${tag}-other-target`,
	b: `md-${tag}-b`,
};

function side(cost: number, pnl: number) {
	return {
		cost: cost.toFixed(8),
		pnl: pnl.toFixed(8),
		ret: cost > 0 ? ((100 * pnl) / cost).toFixed(8) : null,
	};
}

function makeRow(args: {
	account: string;
	ourWallet: string;
	targetWallet: string;
	market: string;
	finishedAt: Date;
	absGap: number | null;
	signed?: 1 | -1;
}) {
	const entered = args.absGap !== null;
	const sign = args.signed ?? 1;
	const our = side(entered ? 10 : 0, entered ? 1 : 0); // +10%
	const targetReturn = entered ? 10 + sign * (args.absGap as number) : 5;
	const target = side(1000, (1000 * targetReturn) / 100);
	const signed = entered ? sign * (args.absGap as number) : null;
	return {
		ourWallet: args.ourWallet,
		targetWallet: args.targetWallet,
		market: args.market,
		calculatorVersion: 2,
		billingAccountId: args.account,
		finishedAt: args.finishedAt,
		ourLegs: entered ? 2 : 0,
		ourCostUsdc: our.cost,
		ourPnlUsdc: our.pnl,
		ourReturnPct: our.ret,
		ourFeesUsdc: entered ? "0.1" : "0",
		targetLegs: 3,
		targetCostUsdc: target.cost,
		targetPnlUsdc: target.pnl,
		targetReturnPct: Number(target.ret).toFixed(8),
		targetFeesUsdc: "5",
		entered,
		signedGapPct: signed === null ? null : signed.toFixed(8),
		absGapPct: args.absGap === null ? null : args.absGap.toFixed(8),
		rowHash: `h-${args.market}`,
		runId: RUN_A,
	};
}

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

async function read(
	principalId: string,
	input: Record<string, unknown>,
): Promise<
	| { status: "ok"; data: PolyAccountMarketDeltasResponse }
	| { status: "denied" | "not_found" | "invalid_input" | "failed" }
> {
	const outcome = await executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test.market_deltas",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyAccountReadMarketDeltasOperation,
		principalId,
		rawInput: input,
		eventName: "feature.poly_account.market_deltas.complete",
		handler: marketDeltasAccountReadHandler,
		classifyError: classifyMarketDeltasError,
	});
	return outcome.status === "ok"
		? { status: "ok", data: outcome.data }
		: { status: outcome.status };
}

const q = (extra: Record<string, unknown> = {}) => ({
	billing_account_id: ACCOUNT_A,
	interval: "1W",
	...extra,
});

describe("poly.account.market-deltas.v1 over saved rows", () => {
	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			[OWNER_A, OWNER_B, STRANGER, DELEGATE].map((id) => ({
				id,
				name: `md-read-${id}`,
				walletAddress: hex40(),
			})),
		);
		await seed.insert(billingAccounts).values([
			{ id: ACCOUNT_A, ownerUserId: OWNER_A, balanceCredits: 0n },
			{ id: ACCOUNT_B, ownerUserId: OWNER_B, balanceCredits: 0n },
		]);
		for (const [account, owner, wallet] of [
			[ACCOUNT_A, OWNER_A, WALLET_A],
			[ACCOUNT_B, OWNER_B, WALLET_B],
		] as const) {
			await seed.insert(polyWalletConnections).values({
				billingAccountId: account,
				createdByUserId: owner,
				privyWalletId: `privy-${account}`,
				address: wallet,
				funderAddress: wallet,
				clobApiKeyCiphertext: Buffer.from("component-test"),
				encryptionKeyId: "component-test",
				custodialConsentAcceptedAt: new Date(),
				custodialConsentActorKind: "user",
				custodialConsentActorId: owner,
			});
		}
		await seedAccountGrant(seed, {
			principalId: DELEGATE,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});

		const at = (i: number) => new Date(NOW - (i + 1) * HOUR);
		await seed.insert(polyMarketDeltaRows).values([
			// Alternate the sign: the measure is |gap|, so the sign must change nothing.
			...GAPS.map((gap, i) =>
				makeRow({
					account: ACCOUNT_A,
					ourWallet: WALLET_A,
					targetWallet: TARGET_1,
					market: markets.entered[i] as string,
					finishedAt: at(i),
					absGap: gap,
					signed: i % 2 === 0 ? 1 : -1,
				}),
			),
			...markets.unentered.map((market, i) =>
				makeRow({
					account: ACCOUNT_A,
					ourWallet: WALLET_A,
					targetWallet: TARGET_1,
					market,
					finishedAt: at(40 + i),
					absGap: null,
				}),
			),
			// Outside 1W, inside ALL.
			// A replaced funder wallet that never has a run: only the ALL window reaches it.
			makeRow({
				account: ACCOUNT_A,
				ourWallet: OLD_WALLET,
				targetWallet: TARGET_1,
				market: markets.old,
				finishedAt: new Date(NOW - 40 * DAY),
				absGap: 999,
			}),
			// A second target of the same account: a paused target keeps its history.
			makeRow({
				account: ACCOUNT_A,
				ourWallet: WALLET_A,
				targetWallet: TARGET_2,
				market: markets.other,
				finishedAt: at(3),
				absGap: 12,
			}),
			makeRow({
				account: ACCOUNT_B,
				ourWallet: WALLET_B,
				targetWallet: TARGET_1,
				market: markets.b,
				finishedAt: at(1),
				absGap: 77,
			}),
		]);
		const run = (id: string, wallet: string, endedAgoMs: number) => ({
			id,
			walletAddress: wallet,
			calculatorVersion: 2,
			windowStart: new Date(NOW - 30 * DAY),
			windowEnd: new Date(NOW),
			startedAt: new Date(NOW - endedAgoMs - 60_000),
			endedAt: new Date(NOW - endedAgoMs),
			complete: true,
		});
		await seed.insert(polyMarketDeltaRuns).values([
			run(RUN_A, WALLET_A, 5 * 60_000),
			run(RUN_TARGET_1, TARGET_1, 10 * 60_000),
			run(randomUUID(), TARGET_2, 20 * 60_000),
			// Account B: its walks are 3 hours old, so its rows are stale.
			run(RUN_B, WALLET_B, 3 * HOUR),
			run(RUN_TARGET_B, TARGET_1, 3 * HOUR),
		]);
		const leg = (wallet: string, n: number, cost: number) => ({
			walletAddress: wallet,
			conditionId: `0x${tag}${n}`,
			tokenId: `${tag}${n}`,
			status: "REDEEMABLE",
			eventSlug: markets.entered[0] as string,
			avgPrice: 0.24,
			totalSize: 5,
			currentSize: 5,
			totalCostUsdc: cost,
			realizedPnl: 0,
			payloadHash: `h${n}`,
			lastSeenRunId: RUN_A,
		});
		// Title, outcome and settle price come from the one per-condition resolution truth.
		const resolution = (n: number, title: string) => ({
			conditionId: `0x${tag}${n}`,
			eventSlug: markets.entered[0] as string,
			title,
			tokenIds: [`${tag}${n}`, `${tag}${n}9`],
			outcomes: ["Nemiga", "Other"],
			payouts: [0, 1],
			closedTime: new Date(NOW - DAY),
			eventClosed: true,
			eventClosedTime: new Date(NOW - DAY),
		});
		await seed
			.insert(polyMarketResolutions)
			.values([
				resolution(1, "CS2: TS7 vs Nemi1 - Map 1"),
				resolution(2, "CS2: TS7 vs Nemi1 - Match Winner"),
			]);
		await seed
			.insert(polyPublicPositionLegs)
			.values([leg(WALLET_A, 1, 1.2), leg(TARGET_1, 2, 41_000)]);
	});

	afterAll(async () => {
		const seed = getSeedDb();
		const wallets = [WALLET_A, WALLET_B, TARGET_1, TARGET_2];
		await deleteAccountGrants(seed, [ACCOUNT_A]);
		await seed
			.delete(polyMarketDeltaRows)
			.where(
				inArray(polyMarketDeltaRows.billingAccountId, [ACCOUNT_A, ACCOUNT_B]),
			);
		await seed
			.delete(polyPublicPositionLegs)
			.where(inArray(polyPublicPositionLegs.walletAddress, wallets));
		await seed
			.delete(polyMarketResolutions)
			.where(inArray(polyMarketResolutions.conditionId, [`0x${tag}1`, `0x${tag}2`]));
		await seed
			.delete(polyMarketDeltaRuns)
			.where(inArray(polyMarketDeltaRuns.walletAddress, wallets));
		await seed
			.delete(polyWalletConnections)
			.where(
				inArray(polyWalletConnections.billingAccountId, [ACCOUNT_A, ACCOUNT_B]),
			);
		await seed
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [ACCOUNT_A, ACCOUNT_B]));
		await seed
			.delete(users)
			.where(inArray(users.id, [OWNER_A, OWNER_B, STRANGER, DELEGATE]));
	});

	it("the owner and an approved agent read identical rows; a stranger and another tenant get the denial", async () => {
		const owner = await read(OWNER_A, q({ limit: "100" }));
		const agent = await read(DELEGATE, q({ limit: "100" }));
		expect(owner.status).toBe("ok");
		expect(agent.status).toBe("ok");
		if (owner.status !== "ok" || agent.status !== "ok") return;
		const strip = (r: PolyAccountMarketDeltasResponse) => ({
			...r,
			captured_at: "x",
			window: "x",
			// Two reads a second apart age the run by one second; age is wall-clock, not row data.
			freshness: { ...r.freshness, age_seconds: 0 },
		});
		expect(strip(agent.data)).toEqual(strip(owner.data));
		expect(owner.data.markets.length).toBeGreaterThan(0);
		// Another tenant's market never appears in tenant A's answer.
		expect(owner.data.markets.map((m) => m.market)).not.toContain(markets.b);

		expect((await read(STRANGER, q())).status).toBe("denied");
		// Owner B names account A: the same denial as an absent account.
		expect((await read(OWNER_B, q())).status).toBe("denied");
		expect(
			(await read(OWNER_B, q({ billing_account_id: randomUUID() }))).status,
		).toBe("denied");
	});

	it("aggregates cover every row of the window and equal an independent recomputation", async () => {
		// limit=0 reads the aggregate only; a 5-row page must not change it.
		const only = await read(
			OWNER_A,
			q({ limit: "0", target_wallet: TARGET_1 }),
		);
		const paged = await read(
			OWNER_A,
			q({ limit: "5", target_wallet: TARGET_1 }),
		);
		if (only.status !== "ok" || paged.status !== "ok")
			throw new Error("read failed");
		expect(only.data.markets).toEqual([]);
		expect(paged.data.aggregate).toEqual(only.data.aggregate);

		const a = only.data.aggregate;
		const sorted = [...GAPS].sort((x, y) => x - y);
		const mid = Math.floor(sorted.length / 2);
		const median =
			sorted.length % 2
				? sorted[mid]
				: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
		const eligible = GAPS.length + UNENTERED;
		const within = GAPS.filter((g) => g <= 10).length;
		expect(a?.eligible_markets).toBe(eligible);
		expect(a?.comparable_markets).toBe(GAPS.length);
		expect(a?.follow_rate_pct).toBeCloseTo((100 * GAPS.length) / eligible, 5);
		expect(a?.within_threshold_share_pct).toBeCloseTo(
			(100 * within) / eligible,
			5,
		);
		expect(a?.within_threshold_share_of_comparable_pct).toBeCloseTo(
			(100 * within) / GAPS.length,
			5,
		);
		expect(a?.median_abs_gap_pct).toBeCloseTo(median as number, 5);
		expect(a?.mean_abs_gap_pct).toBeCloseTo(
			GAPS.reduce((s, g) => s + g, 0) / GAPS.length,
			5,
		);
		const bins = new Array(7).fill(0) as number[];
		for (const g of GAPS) bins[EDGES.filter((edge) => g >= edge).length] += 1;
		expect(a?.histogram.map((b) => b.count)).toEqual(bins);
		expect(a?.histogram.reduce((s, b) => s + b.count, 0)).toBe(GAPS.length);
		// Fees: 0.1 per entered row over our cost of 10 per entered row.
		expect(a?.our_fees_usdc).toBeCloseTo(0.1 * GAPS.length, 5);
		expect(a?.fee_share_pct).toBeCloseTo(1, 5);
	});

	it("the window decides the rows: 1W drops a 40-day-old market, ALL keeps it, and every target of the account counts", async () => {
		const week = await read(OWNER_A, q({ limit: "0" }));
		const all = await read(OWNER_A, q({ limit: "0", interval: "ALL" }));
		if (week.status !== "ok" || all.status !== "ok")
			throw new Error("read failed");
		// Both targets: 25 + 3 unentered + the second target's one market.
		expect(week.data.aggregate?.eligible_markets).toBe(
			GAPS.length + UNENTERED + 1,
		);
		expect(all.data.aggregate?.eligible_markets).toBe(
			GAPS.length + UNENTERED + 2,
		);
		const explicit = await read(
			OWNER_A,
			q({
				limit: "0",
				window_start: new Date(NOW - 2.5 * HOUR).toISOString(),
				window_end: new Date(NOW).toISOString(),
			}),
		);
		if (explicit.status !== "ok") throw new Error("read failed");
		expect(explicit.data.aggregate?.eligible_markets).toBe(2); // the markets finished 1h and 2h ago
	});

	it.each(["abs_gap", "finished_at"] as const)(
		"keyset paging by %s walks every row once, through ties and the null tail",
		async (sort) => {
			const total = GAPS.length + UNENTERED + 1;
			const seen: PolyAccountMarketDeltasResponse["markets"] = [];
			let cursor: string | undefined;
			for (let page = 0; page < 20; page += 1) {
				const res = await read(
					OWNER_A,
					q({
						sort,
						limit: "4",
						include_aggregate: "false",
						...(cursor ? { cursor } : {}),
					}),
				);
				if (res.status !== "ok") throw new Error(`page ${page} ${res.status}`);
				expect(res.data.aggregate).toBeNull();
				seen.push(...res.data.markets);
				if (!res.data.next_cursor) break;
				cursor = res.data.next_cursor;
			}
			expect(seen).toHaveLength(total);
			expect(
				new Set(seen.map((m) => `${m.target_wallet}|${m.market}`)).size,
			).toBe(total);
			if (sort === "abs_gap") {
				const gaps = seen.map((m) => m.abs_gap_pct);
				const entered = gaps.filter((g): g is number => g !== null);
				expect(entered).toEqual([...entered].sort((x, y) => y - x));
				// Markets we did not enter come last, after every gap.
				expect(gaps.slice(entered.length).every((g) => g === null)).toBe(true);
				expect(entered[0]).toBe(400);
			} else {
				const times = seen.map((m) => Date.parse(m.finished_at));
				expect(times).toEqual([...times].sort((x, y) => y - x));
			}
		},
	);

	it("a bad cursor is a caller error, not an outage", async () => {
		expect((await read(OWNER_A, q({ cursor: "garbage" }))).status).toBe(
			"invalid_input",
		);
	});

	it("rows carry both signed and absolute gap, per-side figures in percent, and the legs of their own pair", async () => {
		const res = await read(
			OWNER_A,
			q({ sort: "finished_at", limit: "1", target_wallet: TARGET_1 }),
		);
		if (res.status !== "ok") throw new Error("read failed");
		const [first] = res.data.markets;
		expect(first?.market).toBe(markets.entered[0]);
		expect(first?.abs_gap_pct).toBe(0.5);
		expect(first?.signed_gap_pct).toBe(0.5);
		expect(first?.ours).toMatchObject({
			cost_usdc: 10,
			pnl_usdc: 1,
			return_pct: 10,
			fees_usdc: 0.1,
		});
		expect(first?.title).toBe("CS2: TS7 vs Nemi1 - Match Winner");
		expect(first?.legs.map((l) => l.side).sort()).toEqual(["ours", "target"]);
	});

	it("freshness: fresh while the newest complete runs are recent, stale at three hours, and the runs are cited", async () => {
		const fresh = await read(OWNER_A, q({ limit: "0" }));
		if (fresh.status !== "ok") throw new Error("read failed");
		expect(fresh.data.freshness.status).toBe("fresh");
		expect(fresh.data.freshness.runs.map((r) => r.run_id)).toEqual(
			expect.arrayContaining([RUN_A, RUN_TARGET_1]),
		);
		const stale = await read(
			OWNER_B,
			q({ billing_account_id: ACCOUNT_B, limit: "0" }),
		);
		if (stale.status !== "ok") throw new Error("read failed");
		expect(stale.data.freshness.status).toBe("stale");
		expect(stale.data.freshness.age_seconds).toBeGreaterThan(90 * 60);
	});

	it("poly.market-delta@2 reads the same aggregate as node-ai once the owner grants it, and is unavailable before", async () => {
		const reader = createNodeAiMarketDeltaReader({ db: getAppDb, log });
		const request = {
			wallet: WALLET_A,
			target: TARGET_1,
			windowStart: new Date(NOW - 7 * DAY).toISOString(),
			windowEnd: new Date(NOW).toISOString(),
			thresholdPct: 10,
		};
		// No grant yet: no wallet connection is visible to node-ai.
		expect(await reader(request)).toEqual({ status: "authority_unavailable" });

		const seed = getSeedDb();
		await seedAccountGrant(seed, {
			principalId: NODE_AI_PRINCIPAL_ID,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});
		try {
			const result = await reader(request);
			expect(result.status).toBe("ok");
			if (result.status !== "ok") return;
			const direct = await read(OWNER_A, {
				billing_account_id: ACCOUNT_A,
				target_wallet: TARGET_1,
				window_start: request.windowStart,
				window_end: request.windowEnd,
				limit: "0",
			});
			if (direct.status !== "ok") throw new Error("read failed");
			expect(result.aggregate).toEqual(direct.data.aggregate);
			expect(result.freshness.runs.map((r) => r.run_id)).toContain(RUN_A);
			// A wallet of another tenant is not reachable with this grant.
			expect(await reader({ ...request, wallet: WALLET_B })).toEqual({
				status: "authority_unavailable",
			});
		} finally {
			await deleteAccountGrants(seed, [ACCOUNT_A]);
		}
	});
});
