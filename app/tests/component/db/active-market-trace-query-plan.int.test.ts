// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/active-market-trace-query-plan.int.test`
 * Purpose: Prove `active-market-trace` Query 4 (`buildActiveMarketDecisionBatchQuery`,
 *   bug.5358 Option A) uses `LEAKPROOF`
 *   `poly_copy_trade_decisions_account_algorithm_tape_idx` under `appDb` + RLS
 *   (NOT `seedDb` / BYPASSRLS), never `Seq Scan`, `investigation_idx`,
 *   `account_mode_tape_idx`, or `billing_account_idx` + `Sort`, and finds an older
 *   `poly.market-maker.two-sided` row behind `>50` newer `poly.rewards-maker` rows.
 * Scope: Real Postgres component testcontainer.
 * Links: work/items/bug.5358, work/items/task.1791071370
 * @internal
 */

import { randomUUID } from "node:crypto";
import { toUserId, userActor } from "@cogni/ids";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import {
	buildActiveMarketDecisionBatchQuery,
	getActiveMarketTraceForAccount,
} from "@/features/wallet-analysis/server/active-market-trace-read";
import {
	billingAccounts,
	polyWalletConnections,
	users,
} from "@/shared/db/schema";

const ALGO_TAPE_INDEX = "poly_copy_trade_decisions_account_algorithm_tape_idx";
const FORBIDDEN_INDEXES = [
	"poly_copy_trade_decisions_investigation_idx",
	"poly_copy_trade_decisions_account_mode_tape_idx",
	"poly_copy_trade_decisions_billing_account_idx",
];
const BULK_MM_DECISIONS = 15_000;
const BULK_COPY_DECISIONS = 15_000;
const BACKGROUND_MM_DECISIONS = 5_000;
const WEATHER_CONDITION = `0x${"22".repeat(32)}`;
const WEATHER_MARKET_ID = `prediction-market:polymarket:${WEATHER_CONDITION}`;
const MISSING_CONDITION = `0x${"00".repeat(31)}01`;
const MISSING_MARKET_ID = `prediction-market:polymarket:${MISSING_CONDITION}`;

type ExplainNode = {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Index Cond"?: string;
	Plans?: ExplainNode[];
};

type ExplainDocument = { Plan: ExplainNode; "Execution Time": number };

function flattenPlan(node: ExplainNode): ExplainNode[] {
	return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

function readExplainDocument(result: unknown): ExplainDocument {
	const rows = Array.isArray(result)
		? result
		: ((result as { rows?: unknown[] }).rows ?? []);
	const raw = (rows[0] as Record<string, unknown> | undefined)?.["QUERY PLAN"];
	const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
	if (!Array.isArray(parsed) || parsed.length !== 1) {
		throw new Error("Expected one JSON EXPLAIN document");
	}
	return parsed[0] as ExplainDocument;
}

describe("active-market-trace Query 4 Option A plan under appDb RLS (bug.5358)", () => {
	const appDb = getAppDb();
	const seedDb = getSeedDb();

	const userId = randomUUID();
	const bgUserId = randomUUID();
	const accountId = randomUUID();
	const bgAccountId = randomUUID();
	const targetId = randomUUID();
	const walletAddr = `0x${"44".repeat(20)}`;
	const bgWalletAddr = `0x${"55".repeat(20)}`;

	beforeAll(async () => {
		await seedDb.insert(users).values([
			{
				id: userId,
				name: "trace-q4-opt-a-user",
				walletAddress: walletAddr,
			},
			{
				id: bgUserId,
				name: "trace-q4-opt-a-bg-user",
				walletAddress: bgWalletAddr,
			},
		]);
		await seedDb.insert(billingAccounts).values([
			{ id: accountId, ownerUserId: userId, balanceCredits: 0n },
			{ id: bgAccountId, ownerUserId: bgUserId, balanceCredits: 0n },
		]);
		await seedDb.insert(polyWalletConnections).values({
			billingAccountId: accountId,
			createdByUserId: userId,
			kind: "paper",
			address: walletAddr,
			custodialConsentAcceptedAt: new Date("2026-12-01T00:00:00Z"),
			custodialConsentActorKind: "user",
			custodialConsentActorId: userId,
			paperSeedUsdc: "1000.00",
		});

		// Second tenant holds newer market-maker rows (defeating global decided_at_idx)
		// and target holds interleaved copy-trade rows with NULL algorithm_id (defeating
		// account_tape_idx when filtering a specific algorithm).
		await seedDb.execute(sql`
			INSERT INTO poly_copy_trade_decisions (
				billing_account_id, created_by_user_id, target_id, fill_id,
				outcome, reason, intent, decided_at, mode,
				algorithm_id, algorithm_version_id, config_hash,
				input_snapshot_id, assignment_id, correlation_id
			)
			SELECT
				${bgAccountId}, ${bgUserId}, ${targetId}::uuid, 'mm-bg-' || n,
				'skipped', 'bg_skip',
				jsonb_build_object('market_id', 'prediction-market:polymarket:0x' || lpad(to_hex(n % 200), 64, '0')),
				TIMESTAMPTZ '2026-12-27 12:00:00+00' + n * INTERVAL '1 second',
				'paper',
				'poly.market-maker.two-sided',
				'sha256:' || repeat('a', 64),
				'sha256:' || repeat('b', 64),
				'sha256:' || repeat('c', 64),
				'market-maker:bg',
				'corr-bg-' || n
			FROM generate_series(1, ${BACKGROUND_MM_DECISIONS}) AS n
			UNION ALL
			SELECT
				${accountId}, ${userId}, ${targetId}::uuid, 'copy-bulk-' || n,
				'skipped', 'copy_skip',
				jsonb_build_object('market_id', 'prediction-market:polymarket:0x' || lpad(to_hex(n % 200), 64, '0')),
				TIMESTAMPTZ '2026-12-20 00:00:00+00' + n * INTERVAL '1 second',
				'paper',
				NULL, NULL, NULL, NULL, NULL, NULL
			FROM generate_series(1, ${BULK_COPY_DECISIONS}) AS n
			UNION ALL
			SELECT
				${accountId}, ${userId}, ${targetId}::uuid, 'mm-bulk-' || n,
				'skipped', 'bulk_skip',
				jsonb_build_object('market_id', 'prediction-market:polymarket:0x' || lpad(to_hex(n % 200), 64, '0')),
				TIMESTAMPTZ '2026-12-20 00:00:00+00' + n * INTERVAL '1 second',
				'paper',
				'poly.market-maker.two-sided',
				'sha256:' || repeat('a', 64),
				'sha256:' || repeat('b', 64),
				'sha256:' || repeat('c', 64),
				'market-maker:test',
				'corr-mm-' || n
			FROM generate_series(1, ${BULK_MM_DECISIONS}) AS n
			UNION ALL
			SELECT
				${accountId}, ${userId}, ${targetId}::uuid, 'weather-mm-older',
				'placed', 'older_mm_quoted',
				jsonb_build_object(
					'market_id', ${WEATHER_MARKET_ID}::text,
					'plan', jsonb_build_object('status', 'ready', 'detail', 'older-mm', 'quotes', '[]'::jsonb)
				),
				TIMESTAMPTZ '2026-12-27 09:00:00.123456+00',
				'paper',
				'poly.market-maker.two-sided',
				'sha256:' || repeat('a', 64),
				'sha256:' || repeat('b', 64),
				'sha256:' || repeat('d', 64),
				'market-maker:test',
				'corr-weather-mm'
			UNION ALL
			SELECT
				${accountId}, ${userId}, ${targetId}::uuid, 'weather-rm-' || n,
				'placed', 'newer_rm_quoted',
				jsonb_build_object('market_id', ${WEATHER_MARKET_ID}::text, 'status', 'ready', 'orders', '[]'::jsonb),
				TIMESTAMPTZ '2026-12-27 09:00:00.123456+00' + n * INTERVAL '10 microseconds',
				'paper',
				'poly.rewards-maker',
				'sha256:' || repeat('e', 64),
				'sha256:' || repeat('f', 64),
				'sha256:' || repeat('1', 64),
				'rewards-maker:test',
				'corr-weather-rm-' || n
			FROM generate_series(1, 60) AS n
		`);
		await appDb.execute(sql`ANALYZE poly_copy_trade_decisions`);
	}, 60_000);

	afterAll(async () => {
		await seedDb
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [accountId, bgAccountId]));
		await seedDb.delete(users).where(inArray(users.id, [userId, bgUserId]));
		await appDb.execute(sql`ANALYZE poly_copy_trade_decisions`);
	}, 60_000);

	async function explainUnderRls(
		statement: ReturnType<typeof buildActiveMarketDecisionBatchQuery>,
	) {
		return withTenantScope(appDb, userActor(toUserId(userId)), async (tx) => {
			await tx.execute(sql`SET LOCAL statement_timeout = 10000`);
			await tx.execute(sql`SET LOCAL enable_seqscan = off`);
			return tx.execute(
				sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
			);
		});
	}

	function assertUsesAlgoTapeIndex(
		nodes: ExplainNode[],
		expectedBranches: number,
	) {
		const summary = nodes
			.map(
				(n) =>
					`${n["Node Type"]}:${n["Relation Name"] ?? ""}:${n["Index Name"] ?? ""}:${n["Index Cond"] ?? ""}`,
			)
			.join(" | ");
		const algoScans = nodes.filter(
			(n) =>
				(n["Node Type"] === "Index Scan" ||
					n["Node Type"] === "Bitmap Index Scan") &&
				n["Index Name"] === ALGO_TAPE_INDEX,
		);
		expect(algoScans.length, `plan=${summary}`).toBe(expectedBranches);
		for (const scan of algoScans) {
			expect(scan["Index Cond"] ?? "", `cond=${scan["Index Cond"]}`).toContain(
				"billing_account_id",
			);
			expect(scan["Index Cond"] ?? "", `cond=${scan["Index Cond"]}`).toContain(
				"algorithm_id",
			);
		}
		for (const forbidden of FORBIDDEN_INDEXES) {
			expect(
				nodes.some((n) => n["Index Name"] === forbidden),
				`forbidden=${forbidden} plan=${summary}`,
			).toBe(false);
		}
		expect(
			nodes.some(
				(n) =>
					n["Node Type"] === "Seq Scan" &&
					n["Relation Name"] === "poly_copy_trade_decisions",
			),
			`plan=${summary}`,
		).toBe(false);
	}

	it.each([
		{
			label: "omitted algorithm_id (4 UNION ALL branches)",
			marketId: WEATHER_MARKET_ID,
			algo: null,
			expectedBranches: 4,
		},
		{
			label: "explicit poly.market-maker.two-sided",
			marketId: WEATHER_MARKET_ID,
			algo: "poly.market-maker.two-sided",
			expectedBranches: 1,
		},
		{
			label: "missing market 0x0000...0001",
			marketId: MISSING_MARKET_ID,
			algo: "poly.market-maker.two-sided",
			expectedBranches: 1,
		},
	])(
		"seeks account_algorithm_tape_idx under appDb RLS for $label",
		async ({ marketId, algo, expectedBranches }) => {
			const doc = readExplainDocument(
				await explainUnderRls(
					buildActiveMarketDecisionBatchQuery({
						accountId,
						marketId,
						mode: "paper",
						resolvedAlgorithmId: algo,
					}),
				),
			);
			assertUsesAlgoTapeIndex(flattenPlan(doc.Plan), expectedBranches);
			expect(doc["Execution Time"]).toBeLessThan(250);
		},
		60_000,
	);

	it("finds an older poly.market-maker.two-sided row behind 60 newer poly.rewards-maker rows", async () => {
		const res = await withTenantScope(
			appDb,
			userActor(toUserId(userId)),
			async (tx) => {
				await tx.execute(
					sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
				);
				return getActiveMarketTraceForAccount(
					tx,
					accountId,
					{
						condition_id: WEATHER_CONDITION,
						mode: "paper",
						algorithm_id: "poly.market-maker.two-sided",
					},
					"production",
				);
			},
		);
		expect(res).not.toBeNull();
		expect(res?.response.trace.summary.activeReason).toBe("older_mm_quoted");
		expect(res?.response.trace.summary.activeDetail).toBe("older-mm");
	}, 60_000);
});
