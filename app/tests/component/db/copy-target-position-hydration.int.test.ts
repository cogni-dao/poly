// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Real-Postgres proof for lineage-scoped copy-target V2 hydration. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	polyTraderCurrentPositions,
	polyTraderIngestionCursors,
	polyTraderPositionSnapshots,
	polyTraderWallets,
} from "@cogni/poly-db-schema/trader-activity";
import type { TargetBookSnapshotV1 } from "@cogni/poly-market-provider";
import type {
	PolymarketDataApiClient,
	PolymarketUserPosition,
} from "@cogni/poly-market-provider/adapters/polymarket";
import type { WalletExecutionPosition } from "@cogni/poly-node-contracts";
import { legacyHydrationSelect } from "@tests/_fixtures/db/hydration-legacy-select";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { dbTargetSource } from "@/features/algorithms/copy-trade/runtime";
import {
	hydrateCopyTargetPositions,
	persistPositionGapTargetSnapshot,
	readCopyTargetPositionCohorts,
} from "@/features/wallet-analysis/server/copy-target-position-hydration-service";
import {
	buildBoundedMarketExposureWithCoverage,
	readFullComparisonCoverageCounts,
} from "@/features/wallet-analysis/server/market-exposure-service";
import { COPY_TARGET_POSITION_CURSOR_SOURCE } from "@/features/wallet-analysis/server/position-observation-sources";
import {
	billingAccounts,
	polyCopyTradeFills,
	polyCopyTradeTargets,
	polyWalletConnections,
	polyWalletGrants,
	users,
} from "@/shared/db/schema";
import { targetIdFromWallet } from "@/shared/util/poly-target-id";
import { prepareHydrationIndexes } from "../../../../scripts/db/poly-hydration-indexes.mjs";

const suffix = randomUUID().replaceAll("-", "");
const USER_ID = `target-hydration-user-${suffix}`;
const BILLING_ID = `target-hydration-billing-${suffix}`;
const OUR_WALLET = `0x${"31".repeat(20)}` as `0x${string}`;
const PAPER_LOCAL_WALLET = `0x${"32".repeat(20)}` as `0x${string}`;
const TARGET_WALLET = `0x${"42".repeat(20)}` as `0x${string}`;
const CONDITION = `0x${"a1".repeat(32)}`;
const UNRELATED_CONDITION = `0x${"b2".repeat(32)}`;
const ZERO_VALUE_CONDITION = `0x${"d4".repeat(32)}`;
const PAPER_CONDITION = `0x${"e6".repeat(32)}`;
const MISMATCHED_TARGET_CONDITION = `0x${"f7".repeat(32)}`;
const LOCAL_TOKEN = "111111";
const OPPOSITE_TOKEN = "222222";
const UNRELATED_TOKEN = "333333";
const ZERO_VALUE_TOKEN = "444444";
const PAPER_TOKEN = "555555";
const MISMATCHED_TARGET_TOKEN = "666666";
const POSITION_GAP_WALLET = `0x${"73".repeat(20)}` as `0x${string}`;
const POSITION_GAP_CONDITION_A = `0x${"74".repeat(32)}`;
const POSITION_GAP_CONDITION_B = `0x${"75".repeat(32)}`;
const POSITION_GAP_TOKEN_A = "777777";
const POSITION_GAP_OPPOSITE_A = "888888";
const POSITION_GAP_TOKEN_B = "999999";
const POSITION_GAP_OPPOSITE_B = "101010";
const POSITION_GAP_FUTURE_CONDITION = `0x${"76".repeat(32)}`;
const POSITION_GAP_FUTURE_TOKEN = "111213";

function positionGapSnapshot(input: {
	snapshotId: string;
	updatedAt: string;
	sharesA: number;
	includeB: boolean;
}): TargetBookSnapshotV1 {
	const updatedAtMs = Date.parse(input.updatedAt);
	const conditions: Array<TargetBookSnapshotV1["conditions"][number]> = [
		{
			conditionId: POSITION_GAP_CONDITION_A,
			status: "OPEN",
			redeemable: false,
			endDate: "2027-01-01T00:00:00.000Z",
			negativeRisk: false,
			tokens: [
				{
					tokenId: POSITION_GAP_TOKEN_A,
					oppositeTokenId: POSITION_GAP_OPPOSITE_A,
					outcomeIndex: 0,
					shares: input.sharesA,
					averagePrice: 0.4,
					markPrice: 0.75,
				},
				{
					tokenId: POSITION_GAP_OPPOSITE_A,
					oppositeTokenId: POSITION_GAP_TOKEN_A,
					outcomeIndex: 1,
					shares: 0,
					averagePrice: 0,
					markPrice: 0.25,
				},
			],
		},
	];
	if (input.includeB) {
		conditions.push({
			conditionId: POSITION_GAP_CONDITION_B,
			status: "OPEN",
			redeemable: false,
			endDate: null,
			negativeRisk: true,
			tokens: [
				{
					tokenId: POSITION_GAP_TOKEN_B,
					oppositeTokenId: POSITION_GAP_OPPOSITE_B,
					outcomeIndex: 0,
					shares: 20,
					averagePrice: 0.2,
					markPrice: 0.3,
				},
				{
					tokenId: POSITION_GAP_OPPOSITE_B,
					oppositeTokenId: POSITION_GAP_TOKEN_B,
					outcomeIndex: 1,
					shares: 0,
					averagePrice: 0,
					markPrice: 0.7,
				},
			],
		});
	}
	return {
		version: 1,
		snapshotId: input.snapshotId,
		targetWallet: POSITION_GAP_WALLET,
		fullRefreshAtMs: updatedAtMs,
		updatedAtMs,
		expiresAtMs: updatedAtMs + 60_000,
		complete: true,
		refreshStats: {
			kind: "full",
			discoveryRows: conditions.length,
			conditionCount: conditions.length,
			dataApiCalls: 2,
			sourceComputedAt: input.updatedAt,
			sourceMaxSyncedBlock: Math.floor(updatedAtMs / 1_000),
		},
		conditions,
	};
}

function position(
	tokenId: string,
	conditionId = CONDITION,
): PolymarketUserPosition {
	const exact = tokenId === LOCAL_TOKEN;
	return {
		proxyWallet: TARGET_WALLET,
		asset: tokenId,
		conditionId,
		size: exact ? 100 : 25,
		avgPrice: exact ? 0.4 : 0.2,
		initialValue: exact ? 40 : 5,
		currentValue: exact ? 75 : 4,
		cashPnl: exact ? 35 : -1,
		percentPnl: exact ? 87.5 : -20,
		totalBought: exact ? 100 : 25,
		realizedPnl: 0,
		percentRealizedPnl: 0,
		curPrice: exact ? 0.75 : 0.16,
		redeemable: false,
		mergeable: false,
		title: "Hydration market",
		slug: "hydration-market",
		icon: null,
		eventId: "hydration-event",
		eventSlug: "hydration-event",
		outcome: exact ? "YES" : "NO",
		outcomeIndex: exact ? 0 : 1,
		oppositeOutcome: exact ? "NO" : "YES",
		oppositeAsset: exact ? OPPOSITE_TOKEN : LOCAL_TOKEN,
		endDate: "2027-01-01T00:00:00Z",
		negativeRisk: false,
	};
}

function localExecutionPosition(input: {
	conditionId: string;
	tokenId: string;
	status: "open" | "closed";
}): WalletExecutionPosition {
	return {
		positionId: `${input.conditionId}:${input.tokenId}`,
		conditionId: input.conditionId,
		asset: input.tokenId,
		marketTitle: "Hydration market",
		marketSlug: "hydration-market",
		eventSlug: null,
		marketUrl: null,
		outcome: "YES",
		status: input.status,
		openedAt: "2026-10-01T00:00:00.000Z",
		closedAt: input.status === "closed" ? "2026-10-02T00:00:00.000Z" : null,
		resolvesAt: null,
		heldMinutes: 1,
		entryPrice: 0.5,
		currentPrice: input.status === "closed" ? 0 : 0.6,
		size: 10,
		currentValue: input.status === "closed" ? 0 : 6,
		pnlUsd: input.status === "closed" ? -5 : 1,
		pnlPct: input.status === "closed" ? -100 : 20,
		timeline: [],
		events: [],
	};
}

describe("lineage-scoped copy-target V2 hydration", () => {
	const db = getSeedDb();
	let ourTraderWalletId = "";
	let paperTraderWalletId = "";
	let targetTraderWalletId = "";

	beforeAll(async () => {
		await db.insert(users).values({
			id: USER_ID,
			name: USER_ID,
			walletAddress: OUR_WALLET,
		});
		await db.insert(billingAccounts).values({
			id: BILLING_ID,
			ownerUserId: USER_ID,
			balanceCredits: 0n,
		});
		const [connection] = await db
			.insert(polyWalletConnections)
			.values({
				billingAccountId: BILLING_ID,
				createdByUserId: USER_ID,
				privyWalletId: `privy-${suffix}`,
				address: OUR_WALLET,
				funderAddress: OUR_WALLET,
				clobApiKeyCiphertext: Buffer.from("component-test"),
				encryptionKeyId: "component-test",
				custodialConsentAcceptedAt: new Date(),
				custodialConsentActorKind: "user",
				custodialConsentActorId: USER_ID,
			})
			.returning({ id: polyWalletConnections.id });
		if (!connection) throw new Error("connection seed failed");
		await db.insert(polyWalletGrants).values({
			billingAccountId: BILLING_ID,
			walletConnectionId: connection.id,
			createdByUserId: USER_ID,
			scopes: ["poly:trade:buy", "poly:trade:sell"],
			perOrderUsdcCap: "10.00",
			dailyUsdcCap: "100.00",
			hourlyFillsCap: 100,
			expiresAt: new Date("2099-01-01T00:00:00Z"),
		});
		const [ourWallet] = await db
			.insert(polyTraderWallets)
			.values({
				walletAddress: OUR_WALLET,
				kind: "cogni_wallet",
				label: "Our wallet",
			})
			.returning({ id: polyTraderWallets.id });
		const [targetWallet] = await db
			.insert(polyTraderWallets)
			.values({
				walletAddress: TARGET_WALLET,
				kind: "copy_target",
				label: "Target",
			})
			.returning({ id: polyTraderWallets.id });
		if (!ourWallet || !targetWallet) throw new Error("wallet seed failed");
		ourTraderWalletId = ourWallet.id;
		targetTraderWalletId = targetWallet.id;
		const [paperWallet] = await db
			.insert(polyTraderWallets)
			.values({
				walletAddress: PAPER_LOCAL_WALLET,
				kind: "paper_wallet",
				label: "Our paper wallet",
			})
			.returning({ id: polyTraderWallets.id });
		if (!paperWallet) throw new Error("paper wallet seed failed");
		paperTraderWalletId = paperWallet.id;

		await db.insert(polyTraderCurrentPositions).values([
			{
				traderWalletId: ourWallet.id,
				conditionId: CONDITION,
				tokenId: LOCAL_TOKEN,
				shares: "10",
				costBasisUsdc: "5",
				currentValueUsdc: "6",
				avgPrice: "0.5",
				contentHash: `our-${suffix}`,
				lastObservedAt: new Date(),
				raw: { title: "Hydration market", outcome: "YES" },
			},
			{
				traderWalletId: ourWallet.id,
				conditionId: ZERO_VALUE_CONDITION,
				tokenId: ZERO_VALUE_TOKEN,
				active: false,
				shares: "10",
				costBasisUsdc: "5",
				currentValueUsdc: "0",
				avgPrice: "0.5",
				contentHash: `our-zero-${suffix}`,
				lastObservedAt: new Date("2025-01-01T00:00:00Z"),
				raw: { title: "Zero-mark held market", outcome: "YES" },
			},
			{
				traderWalletId: ourWallet.id,
				conditionId: PAPER_CONDITION,
				tokenId: PAPER_TOKEN,
				shares: "10",
				costBasisUsdc: "5",
				currentValueUsdc: "6",
				avgPrice: "0.5",
				contentHash: `our-paper-${suffix}`,
				lastObservedAt: new Date(),
			},
		]);
		await db.insert(polyTraderCurrentPositions).values({
			traderWalletId: paperWallet.id,
			conditionId: PAPER_CONDITION,
			tokenId: PAPER_TOKEN,
			shares: "10",
			costBasisUsdc: "5",
			currentValueUsdc: "6",
			avgPrice: "0.5",
			contentHash: `our-paper-wallet-${suffix}`,
			lastObservedAt: new Date(),
			raw: { title: "Paper hydration market", outcome: "YES" },
		});
		await db.insert(polyCopyTradeTargets).values({
			billingAccountId: BILLING_ID,
			createdByUserId: USER_ID,
			targetWallet: TARGET_WALLET,
		});
		const targetId = targetIdFromWallet(TARGET_WALLET);
		await db.insert(polyCopyTradeFills).values([
			{
				billingAccountId: BILLING_ID,
				createdByUserId: USER_ID,
				targetId,
				fillId: `data-api:0x${"c3".repeat(32)}:${LOCAL_TOKEN}:BUY:1791320000000`,
				marketId: CONDITION,
				observedAt: new Date(),
				clientOrderId: `hydration-${suffix}`,
				orderId: `order-${suffix}`,
				status: "filled",
				positionLifecycle: "open",
				shares: "10",
				price: "0.5",
				feesUsdc: "0",
				attributes: {
					target_wallet: TARGET_WALLET,
					condition_id: CONDITION,
					token_id: LOCAL_TOKEN,
					filled_size_usdc: 5,
					position_gap_version: "3",
					realized_fill_source: "clob_associated_trades",
				},
			},
			{
				billingAccountId: BILLING_ID,
				createdByUserId: USER_ID,
				targetId,
				fillId: `data-api:0x${"e6".repeat(32)}:${PAPER_TOKEN}:BUY:1791320000002`,
				marketId: PAPER_CONDITION,
				observedAt: new Date(),
				clientOrderId: `hydration-paper-${suffix}`,
				orderId: `order-paper-${suffix}`,
				status: "filled",
				positionLifecycle: "open",
				mode: "paper",
				shares: "10",
				price: "0.5",
				feesUsdc: "0",
				attributes: {
					target_wallet: TARGET_WALLET,
					condition_id: PAPER_CONDITION,
					token_id: PAPER_TOKEN,
					filled_size_usdc: 5,
				},
			},
			{
				billingAccountId: BILLING_ID,
				createdByUserId: USER_ID,
				targetId,
				fillId: `data-api:0x${"e5".repeat(32)}:${ZERO_VALUE_TOKEN}:BUY:1791320000001`,
				marketId: ZERO_VALUE_CONDITION,
				observedAt: new Date(),
				clientOrderId: `hydration-zero-${suffix}`,
				orderId: `order-zero-${suffix}`,
				status: "filled",
				positionLifecycle: "loser",
				shares: "10",
				price: "0.5",
				feesUsdc: "0",
				attributes: {
					target_wallet: TARGET_WALLET,
					condition_id: ZERO_VALUE_CONDITION,
					token_id: ZERO_VALUE_TOKEN,
					filled_size_usdc: 5,
				},
			},
		]);

		// Opposite-only target fact proves condition-level matching is not enough.
		const opposite = position(OPPOSITE_TOKEN);
		await db.insert(polyTraderPositionSnapshots).values({
			traderWalletId: targetWallet.id,
			conditionId: CONDITION,
			tokenId: OPPOSITE_TOKEN,
			shares: opposite.size.toFixed(8),
			costBasisUsdc: opposite.initialValue.toFixed(8),
			currentValueUsdc: opposite.currentValue.toFixed(8),
			avgPrice: opposite.avgPrice.toFixed(8),
			contentHash: `opposite-${suffix}`,
			capturedAt: new Date(),
			raw: opposite as unknown as Record<string, unknown>,
		});
		const paperOnly = position(PAPER_TOKEN, PAPER_CONDITION);
		await db.insert(polyTraderPositionSnapshots).values({
			traderWalletId: targetWallet.id,
			conditionId: PAPER_CONDITION,
			tokenId: PAPER_TOKEN,
			shares: paperOnly.size.toFixed(8),
			costBasisUsdc: paperOnly.initialValue.toFixed(8),
			currentValueUsdc: paperOnly.currentValue.toFixed(8),
			avgPrice: paperOnly.avgPrice.toFixed(8),
			contentHash: `paper-only-${suffix}`,
			capturedAt: new Date(),
			raw: paperOnly as unknown as Record<string, unknown>,
		});
		await db.insert(polyTraderCurrentPositions).values([
			{
				traderWalletId: targetWallet.id,
				conditionId: PAPER_CONDITION,
				tokenId: PAPER_TOKEN,
				shares: paperOnly.size.toFixed(8),
				costBasisUsdc: paperOnly.initialValue.toFixed(8),
				currentValueUsdc: paperOnly.currentValue.toFixed(8),
				avgPrice: paperOnly.avgPrice.toFixed(8),
				contentHash: `paper-only-${suffix}`,
				lastObservedAt: new Date(),
				raw: paperOnly as unknown as Record<string, unknown>,
			},
			{
				traderWalletId: targetWallet.id,
				conditionId: CONDITION,
				tokenId: OPPOSITE_TOKEN,
				shares: opposite.size.toFixed(8),
				costBasisUsdc: opposite.initialValue.toFixed(8),
				currentValueUsdc: opposite.currentValue.toFixed(8),
				avgPrice: opposite.avgPrice.toFixed(8),
				contentHash: `opposite-${suffix}`,
				lastObservedAt: new Date(),
				raw: opposite as unknown as Record<string, unknown>,
			},
			{
				traderWalletId: targetWallet.id,
				conditionId: UNRELATED_CONDITION,
				tokenId: UNRELATED_TOKEN,
				shares: "7",
				costBasisUsdc: "3",
				currentValueUsdc: "4",
				avgPrice: "0.4",
				contentHash: `unrelated-${suffix}`,
				lastObservedAt: new Date(),
			},
		]);
	});

	afterAll(async () => {
		await db
			.delete(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.billingAccountId, BILLING_ID));
		await db
			.delete(polyCopyTradeTargets)
			.where(eq(polyCopyTradeTargets.billingAccountId, BILLING_ID));
		await db
			.delete(polyWalletConnections)
			.where(eq(polyWalletConnections.billingAccountId, BILLING_ID));
		await db
			.delete(polyTraderWallets)
			.where(eq(polyTraderWallets.id, ourTraderWalletId));
		await db
			.delete(polyTraderWallets)
			.where(eq(polyTraderWallets.id, paperTraderWalletId));
		await db
			.delete(polyTraderWallets)
			.where(eq(polyTraderWallets.id, targetTraderWalletId));
		await db.delete(billingAccounts).where(eq(billingAccounts.id, BILLING_ID));
		await db.delete(users).where(eq(users.id, USER_ID));
	});

	it("refuses index collisions, cleans only owned failed builds, and replays safely", async () => {
		const client = await getAppDb().$client.reserve();
		const folder = fileURLToPath(
			new URL("../../../src/adapters/server/db/migrations", import.meta.url),
		);
		const badId = `oversized-${suffix}`;
		try {
			await client.unsafe(
				'DROP INDEX CONCURRENTLY "poly_copy_trade_fills_hydration_identity_idx"',
			);
			await client.unsafe(
				'CREATE INDEX "poly_copy_trade_fills_hydration_identity_idx" ON poly_copy_trade_fills (target_id)',
			);
			await expect(prepareHydrationIndexes(client, folder)).rejects.toThrow(
				"definition collision",
			);
			const [untouched] =
				await client`SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('poly_copy_trade_fills_hydration_identity_idx')`;
			expect(untouched?.indisvalid).toBe(true);
			// Only this test owns the collision, so the test removes it explicitly.
			await client.unsafe(
				'DROP INDEX CONCURRENTLY "poly_copy_trade_fills_hydration_identity_idx"',
			);
			const [original] = await db
				.select()
				.from(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, `hydration-${suffix}`));
			if (!original) throw new Error("missing fixture");
			await db.insert(polyCopyTradeFills).values({
				...original,
				fillId: badId,
				clientOrderId: badId,
				orderId: badId,
				attributes: {
					...original.attributes,
					condition_id: Array.from({ length: 1000 }, () => randomUUID()).join(
						"",
					),
				},
			});
			// The exact expected index fails on an oversized key. Each attempted build
			// is absent-before-create, definition-verified, marked owned and cleaned.
			await expect(prepareHydrationIndexes(client, folder)).rejects.toThrow();
			const [absent] =
				await client`SELECT to_regclass('poly_copy_trade_fills_hydration_identity_idx') AS index`;
			expect(absent?.index).toBeNull();
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, badId));
			await prepareHydrationIndexes(client, folder);
			await prepareHydrationIndexes(client, folder);
			const [valid] =
				await client`SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('poly_copy_trade_fills_hydration_identity_idx')`;
			expect(valid?.indisvalid).toBe(true);
		} finally {
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, badId));
			// The disposable fixture owner may remove a collision; production may not.
			const [state] =
				await client`SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE indexrelid=to_regclass('poly_copy_trade_fills_hydration_identity_idx')`;
			if (state?.definition.endsWith("(target_id)"))
				await client.unsafe(
					'DROP INDEX CONCURRENTLY "poly_copy_trade_fills_hydration_identity_idx"',
				);
			try {
				await prepareHydrationIndexes(client, folder);
			} finally {
				try {
					await client`RESET lock_timeout`;
					await client`RESET statement_timeout`;
				} finally {
					client.release();
				}
			}
		}
	}, 60_000);
	it("builds and verifies P&L completeness indexes through the concurrent preflight", async () => {
		const client = await getAppDb().$client.reserve();
		const folder = fileURLToPath(
			new URL("../../../src/adapters/server/db/migrations", import.meta.url),
		);
		const entries: Array<{
			name: string;
			definition: string;
			ddlHash: string;
		}> = JSON.parse(
			readFileSync(`${folder}/0122_hydration-indexes.json`, "utf8"),
		);
		const statements = readFileSync(
			`${folder}/0122_clean_whiplash.sql`,
			"utf8",
		).split("--> statement-breakpoint");
		try {
			for (const entry of entries) {
				await client.unsafe(`DROP INDEX CONCURRENTLY public."${entry.name}"`);
			}
			// Missing/disabled Stage A trigger must refuse before creating indexes.
			await client.unsafe(
				"ALTER TABLE poly_copy_trade_fills DISABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg",
			);
			try {
				await expect(prepareHydrationIndexes(client, folder)).rejects.toThrow(
					"stage A prerequisite missing or disabled trigger",
				);
			} finally {
				await client.unsafe(
					"ALTER TABLE poly_copy_trade_fills ENABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg",
				);
			}
			await prepareHydrationIndexes(client, folder);
			for (const entry of entries) {
				const [state] =
					await client`SELECT i.indisvalid, i.indisready, i.indislive,
					pg_get_indexdef(i.indexrelid) AS definition,
					obj_description(i.indexrelid, 'pg_class') AS marker
					FROM pg_index i WHERE i.indexrelid = to_regclass(${`public.${entry.name}`})`;
				expect(state).toMatchObject({
					indisvalid: true,
					indisready: true,
					indislive: true,
					definition: entry.definition,
					marker: `poly-murmur:task.1791071044:${entry.ddlHash}`,
				});
			}
			await prepareHydrationIndexes(client, folder);
		} finally {
			// Restore the disposable test DB even when a manifest assertion fails.
			await client.unsafe(
				"ALTER TABLE poly_copy_trade_fills ENABLE TRIGGER poly_copy_trade_fills_pnl_digest_trg",
			);
			for (const statement of statements) await client.unsafe(statement);
			await client`RESET lock_timeout`;
			await client`RESET statement_timeout`;
			client.release();
		}
	}, 60_000);

	it("preserves oversized ledger identities across insert, predicate transitions and index build", async () => {
		const client = await getAppDb().$client.reserve();
		const folder = fileURLToPath(
			new URL("../../../src/adapters/server/db/migrations", import.meta.url),
		);
		const identity = `large-${"x".repeat(40000)}`;
		const ids = ["paper", "legacy", "status", "shares", "indexed"].map(
			(x) => `pnl-large-${x}-${suffix}`,
		);
		const [paperId, legacyId, statusId, sharesId, indexedId] = ids;
		if (!paperId || !legacyId || !statusId || !sharesId || !indexedId)
			throw new Error("missing fixture IDs");
		try {
			const [original] = await db
				.select()
				.from(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, `hydration-${suffix}`));
			if (!original) throw new Error("missing fixture");
			await client.unsafe(
				'DROP INDEX CONCURRENTLY "poly_copy_trade_fills_pnl_completeness_idx"',
			);
			for (const [i, id] of ids.slice(0, 4).entries()) {
				await db.insert(polyCopyTradeFills).values({
					...original,
					fillId: id,
					clientOrderId: id,
					orderId: null,
					positionLifecycle: "closed",
					...(i === 1
						? {}
						: {
								algorithmId: "poly.market-maker.two-sided",
								algorithmVersionId: `sha256:${"a".repeat(64)}`,
								configHash: `sha256:${"b".repeat(64)}`,
								inputSnapshotId: `sha256:${"c".repeat(64)}`,
								assignmentId: id,
								correlationId: id,
							}),
					mode: i === 0 ? "paper" : "live",
					status: i < 2 ? "filled" : "canceled",
					shares: null,
					attributes: { ...original.attributes, condition_id: identity },
				});
			}
			await prepareHydrationIndexes(client, folder);
			await db.insert(polyCopyTradeFills).values({
				...original,
				fillId: indexedId,
				clientOrderId: indexedId,
				orderId: null,
				status: "filled",
				shares: null,
				attributes: { ...original.attributes, condition_id: identity },
			});
			await db
				.update(polyCopyTradeFills)
				.set({ status: "partial" })
				.where(eq(polyCopyTradeFills.fillId, statusId));
			await db
				.update(polyCopyTradeFills)
				.set({ shares: "1" })
				.where(eq(polyCopyTradeFills.fillId, sharesId));
			const rows = await db
				.select({ attributes: polyCopyTradeFills.attributes })
				.from(polyCopyTradeFills)
				.where(
					sql`${polyCopyTradeFills.fillId} IN (${sql.join(
						ids.map((id) => sql`${id}`),
						sql`, `,
					)})`,
				);
			expect(rows).toHaveLength(5);
			expect(
				rows.every((row) => row.attributes?.condition_id === identity),
			).toBe(true);
		} finally {
			await db.delete(polyCopyTradeFills).where(
				sql`${polyCopyTradeFills.fillId} IN (${sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `,
				)})`,
			);
			try {
				await prepareHydrationIndexes(client, folder);
			} finally {
				await client`RESET lock_timeout`;
				await client`RESET statement_timeout`;
				client.release();
			}
		}
	}, 60_000);

	it("selects indexed observable lineage without ranking unrelated fill history", async () => {
		const background = `hydration-background-${suffix}`;
		await db.insert(users).values({
			id: background,
			name: background,
			walletAddress: `0x${randomUUID().replaceAll("-", "")}${suffix.slice(0, 8)}`,
		});
		await db
			.insert(billingAccounts)
			.values({ id: background, ownerUserId: background, balanceCredits: 0n });
		try {
			await db.execute(sql`
        INSERT INTO poly_copy_trade_fills
        (billing_account_id, created_by_user_id, target_id, fill_id, market_id,
         observed_at, client_order_id, order_id, status, position_lifecycle, shares, attributes)
        SELECT ${background}, ${USER_ID}, ${targetIdFromWallet(TARGET_WALLET)}::uuid,
         'background-' || n, ${CONDITION}, NOW(),
         ${suffix} || '-background-' || n, ${suffix} || '-order-' || n,
         'filled', 'closed', 1,
         jsonb_build_object('target_wallet', ${TARGET_WALLET}::text, 'condition_id', ${CONDITION}::text, 'token_id', n::text)
        FROM generate_series(1, 20000) n
      `);
			await db.execute(sql`
        INSERT INTO poly_copy_trade_fills
          (billing_account_id, created_by_user_id, target_id, fill_id, market_id,
           observed_at, client_order_id, order_id, status, position_lifecycle, shares, attributes)
        SELECT f.billing_account_id, f.created_by_user_id, f.target_id,
          ${`load-${suffix}-`} || n, f.market_id, TIMESTAMPTZ '2025-01-01',
          ${`load-client-${suffix}-`} || n, ${`load-order-${suffix}-`} || n,
          f.status, f.position_lifecycle, f.shares, f.attributes
        FROM poly_copy_trade_fills f CROSS JOIN generate_series(1, 5000) n
        WHERE f.client_order_id = ${`hydration-${suffix}`}
      `);

			await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
			let statement: SQL | undefined;
			await readCopyTargetPositionCohorts({
				execute: async (query) => {
					statement = query;
					return [];
				},
			});
			if (!statement) throw new Error("selector did not execute");
			// ANALYZE alone cannot pin the plan; with seqscan off a Seq Scan appears
			// only when no index path exists (bug.5240).
			const result = await db.transaction(async (tx) => {
				await tx.execute(sql`SET LOCAL enable_seqscan = off`);
				return tx.execute(
					sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
				);
			});
			const rows = Array.isArray(result) ? result : result.rows;
			const raw = rows[0]?.["QUERY PLAN"];
			const document = (typeof raw === "string" ? JSON.parse(raw) : raw)[0];
			type Plan = {
				"Node Type": string;
				"Relation Name"?: string;
				"Index Cond"?: string;
				"Actual Rows"?: number;
				Plans?: Plan[];
			};
			const flatten = (node: Plan): Plan[] => [
				node,
				...(node.Plans ?? []).flatMap(flatten),
			];
			const before = await db.execute(
				sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${legacyHydrationSelect}`,
			);
			const beforeRows = Array.isArray(before) ? before : before.rows;
			const beforeRaw = beforeRows[0]?.["QUERY PLAN"];
			const beforeDocument = (
				typeof beforeRaw === "string" ? JSON.parse(beforeRaw) : beforeRaw
			)[0];
			expect(
				flatten(beforeDocument.Plan).some(
					(n) => n["Node Type"] === "WindowAgg",
				),
			).toBe(true);
			const definitions = await db.execute(
				sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename='poly_copy_trade_fills' AND indexname LIKE '%hydration%'`,
			);
			const forced = await db.transaction(async (tx) => {
				await tx.execute(sql`SET LOCAL enable_sort=off`);
				return tx.execute(
					sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
				);
			});
			console.log(
				JSON.stringify({
					probe: "hydration_index_diagnostic",
					definitions,
					forced,
				}),
			);
			const nodes = flatten(document.Plan);
			console.log(
				JSON.stringify({
					probe: "hydration_plan_diagnostic",
					plan: document,
					baseline_plan: beforeDocument,
				}),
			);
			expect(nodes.some((n) => n["Node Type"] === "WindowAgg")).toBe(false);
			expect(
				nodes.some(
					(n) =>
						n["Node Type"] === "Seq Scan" &&
						n["Relation Name"] === "poly_copy_trade_fills",
				),
			).toBe(false);
			expect(
				nodes
					.filter((n) => n["Node Type"] === "Sort")
					.every((n) => (n["Actual Rows"] ?? 0) < 1000),
			).toBe(true);
			const sortRows = (plan: Plan) =>
				Math.max(
					0,
					...flatten(plan)
						.filter((n) => n["Node Type"] === "Sort")
						.map((n) => n["Actual Rows"] ?? 0),
				);
			expect(sortRows(document.Plan)).toBeLessThan(
				sortRows(beforeDocument.Plan),
			);

			const summarize = (samples: number[]) => {
				const sorted = [...samples].sort((a, b) => a - b);
				return {
					raw: samples,
					p50: sorted[Math.floor(sorted.length * 0.5)],
					p95: sorted[Math.floor(sorted.length * 0.95)],
					max: sorted.at(-1),
				};
			};
			// Client timing includes pool wait; EXPLAIN above reports server execution separately.
			const measurements: Record<string, unknown> = {};
			for (const load of [false, true]) {
				let slowPlan: unknown;
				const reader: number[] = [];
				const writer: number[] = [];
				let stop = false;
				let writes = 0;
				const writerStart = performance.now();
				const writing = load
					? (async () => {
							while (!stop) {
								const started = performance.now();
								if (writes % 2 === 0) {
									await db.execute(sql`INSERT INTO poly_copy_trade_fills
							(billing_account_id, created_by_user_id, target_id, fill_id, market_id, observed_at, client_order_id, order_id, status, position_lifecycle, shares, attributes)
							SELECT billing_account_id, created_by_user_id, target_id, ${`load-${suffix}-insert-${writes}`}, market_id,
							TIMESTAMPTZ '2024-01-01', ${`load-${suffix}-insert-client-${writes}`}, ${`load-${suffix}-insert-order-${writes}`}, status, position_lifecycle, shares, attributes
							FROM poly_copy_trade_fills WHERE client_order_id=${`hydration-${suffix}`}`);
								} else {
									await db.execute(
										sql`UPDATE poly_copy_trade_fills SET updated_at=NOW() WHERE billing_account_id=${BILLING_ID} AND fill_id=${`load-${suffix}-${(writes % 5000) + 1}`}`,
									);
								}
								writer.push(performance.now() - started);
								writes++;
							}
						})()
					: Promise.resolve();
				try {
					for (let n = 0; n < 105; n++) {
						const started = performance.now();
						await readCopyTargetPositionCohorts(db);
						const duration = performance.now() - started;
						if (n >= 5) reader.push(duration);
						if (n >= 5 && duration > 200 && !slowPlan) {
							slowPlan = await db.execute(
								sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
							);
						}
					}
				} finally {
					stop = true;
					await writing;
				}
				const elapsed = performance.now() - writerStart;
				measurements[load ? "sustained_insert_update" : "idle"] = {
					reader: summarize(reader),
					writer: summarize(writer),
					writes,
					writer_completed_per_second: writes / (elapsed / 1000),
					elapsed_ms: elapsed,
				};
				// Emit evidence before the gate so failures retain the actual workload and plan.
				console.log(
					JSON.stringify({
						probe: "hydration_load_case",
						slow_plan: slowPlan,
						load,
						reader: summarize(reader),
						writer: summarize(writer),
						writes,
						elapsed_ms: elapsed,
						plan_after: await db.execute(
							sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
						),
						fixture_rows: await db.execute(
							sql`SELECT count(*) AS rows FROM poly_copy_trade_fills WHERE billing_account_id=${BILLING_ID}`,
						),
					}),
				);
				// Board: shared CI uses 300ms; production acceptance remains 200ms in Loki.
				expect(summarize(reader).p95).toBeLessThanOrEqual(300);
			}
			const baseline: number[] = [];
			for (let n = 0; n < 100; n++) {
				const started = performance.now();
				await db.execute(legacyHydrationSelect);
				baseline.push(performance.now() - started);
			}
			console.log(
				JSON.stringify({
					probe: "hydration_selector_fixture",
					production_envelope:
						"UNKNOWN; synthetic fixture does not establish production coverage",
					cache:
						"first EXPLAIN above; warmed client samples after five warmups; no cold-cache claim",
					eligible_history: 5000,
					unrelated_history: 20000,
					measurements,
					legacy_client: summarize(baseline),
					plan: document,
					baseline_plan: beforeDocument,
				}),
			);

			expect(await readCopyTargetPositionCohorts(db)).toEqual([
				{
					targetWallet: TARGET_WALLET,
					conditions: [CONDITION, ZERO_VALUE_CONDITION],
					exactLocalKeys: [
						{ conditionId: CONDITION, tokenId: LOCAL_TOKEN },
						{ conditionId: ZERO_VALUE_CONDITION, tokenId: ZERO_VALUE_TOKEN },
					],
				},
			]);
		} finally {
			await db.execute(
				sql`DELETE FROM poly_copy_trade_fills WHERE billing_account_id=${BILLING_ID} AND fill_id LIKE ${`load-${suffix}-%`}`,
			);
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.billingAccountId, background));
			await db
				.delete(billingAccounts)
				.where(eq(billingAccounts.id, background));
			await db.delete(users).where(eq(users.id, background));
			await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
		}
	}, 60_000);

	it("bounds increasing distinct eligible terminal keys under skewed history", async () => {
		const prefix = `distinct-${suffix}-`;
		const reports: unknown[] = [];
		try {
			for (const keys of [10, 100, 1000]) {
				await db.execute(
					sql`DELETE FROM poly_copy_trade_fills WHERE billing_account_id=${BILLING_ID} AND fill_id LIKE ${`${prefix}%`}`,
				);
				await db.execute(sql`INSERT INTO poly_copy_trade_fills
				(billing_account_id,created_by_user_id,target_id,fill_id,market_id,observed_at,client_order_id,order_id,status,position_lifecycle,shares,attributes)
				SELECT ${BILLING_ID},${USER_ID},${targetIdFromWallet(TARGET_WALLET)}::uuid,
				${prefix} || k || '-' || h, '0x' || lpad(to_hex(k),64,'0'), NOW() - h * INTERVAL '1 second',
				${prefix} || k || '-' || h, ${prefix} || 'order-' || k || '-' || h,
				'filled','closed',1,jsonb_build_object('target_wallet',${TARGET_WALLET}::text,'condition_id','0x' || lpad(to_hex(k),64,'0'),'token_id',k::text)
				FROM generate_series(1,${keys}::int) k CROSS JOIN generate_series(1,4) h`);
				// Refresh table statistics after bulk fixture insert so prior-test cleanup
				// ANALYZE (reltuples ~= 2) does not force correlation_idx at keys=100.
				await getAppDb().execute(sql`ANALYZE poly_copy_trade_fills`);
				const samples: number[] = [];
				let stopped = false;
				let writes = 0;
				const writerSamples: number[] = [];
				const writing = (async () => {
					while (!stopped) {
						const start = performance.now();
						await db.execute(
							sql`UPDATE poly_copy_trade_fills SET updated_at=NOW() WHERE billing_account_id=${BILLING_ID} AND fill_id=${`${prefix}1-4`}`,
						);
						writerSamples.push(performance.now() - start);
						writes++;
					}
				})();
				try {
					for (let n = 0; n < 105; n++) {
						const start = performance.now();
						const result = await readCopyTargetPositionCohorts(db);
						if (n >= 5) samples.push(performance.now() - start);
						expect(result[0]?.exactLocalKeys.length).toBe(keys + 2);
					}
				} finally {
					stopped = true;
					await writing;
				}
				let statement: SQL | undefined;
				await readCopyTargetPositionCohorts({
					execute: async (query) => {
						statement = query;
						return [];
					},
				});
				if (!statement) throw new Error("missing selector");
				const serverPlan = await db.execute(
					sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
				);
				const sorted = [...samples].sort((a, b) => a - b);
				reports.push({
					eligible_keys: keys,
					writer_raw_ms: writerSamples,
					writes,
					serverPlan,
					history_per_key: 4,
					terminal_fraction: 1,
					raw_ms: samples,
					p50: sorted[50],
					p95: sorted[95],
					max: sorted.at(-1),
					production_envelope:
						"UNKNOWN; conservative geometric capacity probe, not production coverage",
				});
				console.log(
					JSON.stringify({ probe: "hydration_distinct_capacity", reports }),
				);
				expect(sorted[95]).toBeLessThanOrEqual(300);
			}
		} finally {
			await db.execute(
				sql`DELETE FROM poly_copy_trade_fills WHERE billing_account_id=${BILLING_ID} AND fill_id LIKE ${`${prefix}%`}`,
			);
		}
	}, 90000);

	it("requires a current non-revoked grant and tolerates duplicate valid grants", async () => {
		const grants = await db
			.select()
			.from(polyWalletGrants)
			.where(eq(polyWalletGrants.billingAccountId, BILLING_ID));
		const original = grants[0];
		if (!original) throw new Error("missing grant fixture");
		const duplicateId = randomUUID();
		try {
			const expected = await readCopyTargetPositionCohorts(db);
			await db
				.insert(polyWalletGrants)
				.values({ ...original, id: duplicateId });
			expect(await readCopyTargetPositionCohorts(db)).toEqual(expected);
			await db
				.update(polyWalletGrants)
				.set({ expiresAt: new Date("2000-01-01") })
				.where(eq(polyWalletGrants.billingAccountId, BILLING_ID));
			expect(await readCopyTargetPositionCohorts(db)).toEqual([]);
			await db
				.update(polyWalletGrants)
				.set({ expiresAt: new Date("2099-01-01"), revokedAt: new Date() })
				.where(eq(polyWalletGrants.billingAccountId, BILLING_ID));
			expect(await readCopyTargetPositionCohorts(db)).toEqual([]);
		} finally {
			await db
				.delete(polyWalletGrants)
				.where(eq(polyWalletGrants.id, duplicateId));
			await db
				.update(polyWalletGrants)
				.set({ expiresAt: original.expiresAt, revokedAt: original.revokedAt })
				.where(eq(polyWalletGrants.id, original.id));
		}
	});

	it("keeps competing observable tenant latest facts separate at one snapshot", async () => {
		const other = `observable-${suffix}`;
		const [fill] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, `hydration-${suffix}`));
		const [connection] = await db
			.select()
			.from(polyWalletConnections)
			.where(eq(polyWalletConnections.billingAccountId, BILLING_ID));
		const [grant] = await db
			.select()
			.from(polyWalletGrants)
			.where(eq(polyWalletGrants.billingAccountId, BILLING_ID));
		const [target] = await db
			.select()
			.from(polyCopyTradeTargets)
			.where(eq(polyCopyTradeTargets.billingAccountId, BILLING_ID));
		if (!fill || !connection || !grant || !target)
			throw new Error("missing tenant fixtures");
		await db.insert(users).values({
			id: other,
			name: other,
			walletAddress:
				"0x" + randomUUID().replaceAll("-", "") + suffix.slice(0, 8),
		});
		await db
			.insert(billingAccounts)
			.values({ id: other, ownerUserId: other, balanceCredits: 0n });
		try {
			const connectionId = randomUUID();
			await db.insert(polyWalletConnections).values({
				...connection,
				id: connectionId,
				billingAccountId: other,
				createdByUserId: other,
				privyWalletId: other,
				// Distinct signer, same funder: two active connections cannot share an address.
				address: `0x${randomUUID().replaceAll("-", "")}${suffix.slice(0, 8)}`,
			});
			await db.insert(polyWalletGrants).values({
				...grant,
				id: randomUUID(),
				billingAccountId: other,
				createdByUserId: other,
				walletConnectionId: connectionId,
			});
			await db.insert(polyCopyTradeTargets).values({
				...target,
				id: randomUUID(),
				billingAccountId: other,
				createdByUserId: other,
			});
			await db.insert(polyCopyTradeFills).values({
				...fill,
				billingAccountId: other,
				createdByUserId: other,
				fillId: other,
				clientOrderId: other,
				orderId: other,
				positionLifecycle: "closed",
			});
			await db
				.update(polyCopyTradeFills)
				.set({ attributes: { ...fill.attributes, target_wallet: OUR_WALLET } })
				.where(eq(polyCopyTradeFills.clientOrderId, fill.clientOrderId));
			await db.transaction(async (tx) => {
				await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
				let statement: SQL | undefined;
				await readCopyTargetPositionCohorts({
					execute: async (q) => {
						statement = q;
						return [];
					},
				});
				if (!statement) throw new Error("missing selector");
				const actual = await tx.execute(statement);
				const expected = await tx.execute(legacyHydrationSelect);
				expect(Array.from(actual)).toEqual(Array.from(expected));
				expect(
					Array.from(actual).some((r) => r.condition_id === CONDITION),
				).toBe(true);
			});
		} finally {
			await db
				.update(polyCopyTradeFills)
				.set({ attributes: fill.attributes })
				.where(eq(polyCopyTradeFills.clientOrderId, fill.clientOrderId));
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.billingAccountId, other));
			await db
				.delete(polyCopyTradeTargets)
				.where(eq(polyCopyTradeTargets.billingAccountId, other));
			await db
				.delete(polyWalletGrants)
				.where(eq(polyWalletGrants.billingAccountId, other));
			await db
				.delete(polyWalletConnections)
				.where(eq(polyWalletConnections.billingAccountId, other));
			await db.delete(billingAccounts).where(eq(billingAccounts.id, other));
			await db.delete(users).where(eq(users.id, other));
		}
	});

	it("matches legacy lineage for latest terminal/open and wallet changes at one snapshot", async () => {
		const [original] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, `hydration-${suffix}`));
		if (!original) throw new Error("missing fixture");
		const newer = `parity-new-${suffix}`;
		try {
			await db
				.update(polyCopyTradeFills)
				.set({
					positionLifecycle: "closed",
					observedAt: new Date("2024-01-01"),
				})
				.where(eq(polyCopyTradeFills.clientOrderId, original.clientOrderId));
			await db.insert(polyCopyTradeFills).values({
				...original,
				clientOrderId: newer,
				fillId: newer,
				orderId: newer,
				observedAt: new Date("2026-01-01"),
				positionLifecycle: "open",
			});
			for (const wallet of [TARGET_WALLET, OUR_WALLET]) {
				await db
					.update(polyCopyTradeFills)
					.set({
						attributes: { ...original.attributes, target_wallet: wallet },
					})
					.where(eq(polyCopyTradeFills.clientOrderId, newer));
				await db.transaction(async (tx) => {
					await tx.execute(
						sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`,
					);
					let statement: SQL | undefined;
					await readCopyTargetPositionCohorts({
						execute: async (query) => {
							statement = query;
							return [];
						},
					});
					if (!statement) throw new Error("selector did not execute");
					const current = await tx.execute(statement);
					const old = await tx.execute(legacyHydrationSelect);
					expect(Array.from(current)).toEqual(Array.from(old));
					if (wallet !== TARGET_WALLET)
						expect(
							Array.from(current).some((r) => r.condition_id === CONDITION),
						).toBe(false);
				});
			}
		} finally {
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.clientOrderId, newer));
			await db
				.update(polyCopyTradeFills)
				.set({
					observedAt: original.observedAt,
					positionLifecycle: original.positionLifecycle,
				})
				.where(eq(polyCopyTradeFills.clientOrderId, original.clientOrderId));
		}
	});

	it("keeps normalized fallback identity and exact token matching", async () => {
		const [original] = await db
			.select()
			.from(polyCopyTradeFills)
			.where(eq(polyCopyTradeFills.clientOrderId, `hydration-${suffix}`));
		if (!original) throw new Error("missing realized fixture");
		try {
			await db
				.update(polyCopyTradeFills)
				.set({
					marketId: `prediction-market:polymarket:${CONDITION.toUpperCase()}`,
					attributes: { ...original.attributes, condition_id: "" },
				})
				.where(eq(polyCopyTradeFills.clientOrderId, original.clientOrderId));
			expect(
				(await readCopyTargetPositionCohorts(db))[0]?.exactLocalKeys,
			).toContainEqual({ conditionId: CONDITION, tokenId: LOCAL_TOKEN });
			await db
				.update(polyCopyTradeFills)
				.set({
					attributes: {
						...original.attributes,
						token_id: `${LOCAL_TOKEN}-other`,
					},
				})
				.where(eq(polyCopyTradeFills.clientOrderId, original.clientOrderId));
			expect(
				(await readCopyTargetPositionCohorts(db))[0]?.exactLocalKeys,
			).not.toContainEqual({
				conditionId: CONDITION,
				tokenId: `${LOCAL_TOKEN}-other`,
			});
		} finally {
			await db
				.update(polyCopyTradeFills)
				.set({ marketId: original.marketId, attributes: original.attributes })
				.where(eq(polyCopyTradeFills.clientOrderId, original.clientOrderId));
		}
	});

	it("retains terminal lineage without a current-position row", async () => {
		const removed = await db
			.delete(polyTraderCurrentPositions)
			.where(
				and(
					eq(polyTraderCurrentPositions.traderWalletId, ourTraderWalletId),
					eq(polyTraderCurrentPositions.conditionId, ZERO_VALUE_CONDITION),
				),
			)
			.returning();
		try {
			expect(
				(await readCopyTargetPositionCohorts(db))[0]?.exactLocalKeys,
			).toContainEqual({
				conditionId: ZERO_VALUE_CONDITION,
				tokenId: ZERO_VALUE_TOKEN,
			});
		} finally {
			if (removed.length)
				await db.insert(polyTraderCurrentPositions).values(removed);
		}
	});

	it("rejects target-wallet attributes that disagree with deterministic target lineage", async () => {
		const mismatchedTargetId = randomUUID();
		await db.insert(polyTraderCurrentPositions).values({
			traderWalletId: ourTraderWalletId,
			conditionId: MISMATCHED_TARGET_CONDITION,
			tokenId: MISMATCHED_TARGET_TOKEN,
			shares: "10",
			costBasisUsdc: "5",
			currentValueUsdc: "6",
			avgPrice: "0.5",
			contentHash: `our-mismatched-${suffix}`,
			lastObservedAt: new Date(),
		});
		await db.insert(polyCopyTradeFills).values({
			billingAccountId: BILLING_ID,
			createdByUserId: USER_ID,
			targetId: mismatchedTargetId,
			fillId: `data-api:0x${"f7".repeat(32)}:${MISMATCHED_TARGET_TOKEN}:BUY:1791320000003`,
			marketId: MISMATCHED_TARGET_CONDITION,
			observedAt: new Date(),
			clientOrderId: `hydration-mismatched-${suffix}`,
			orderId: `order-mismatched-${suffix}`,
			status: "filled",
			positionLifecycle: "open",
			mode: "live",
			shares: "10",
			price: "0.5",
			feesUsdc: "0",
			attributes: {
				target_wallet: TARGET_WALLET,
				condition_id: MISMATCHED_TARGET_CONDITION,
				token_id: MISMATCHED_TARGET_TOKEN,
				filled_size_usdc: 5,
			},
		});
		try {
			await expect(readCopyTargetPositionCohorts(db)).rejects.toThrow(
				"invalid copy-target position cohort lineage",
			);
		} finally {
			await db
				.delete(polyCopyTradeFills)
				.where(eq(polyCopyTradeFills.targetId, mismatchedTargetId));
			await db
				.delete(polyTraderCurrentPositions)
				.where(
					and(
						eq(polyTraderCurrentPositions.traderWalletId, ourTraderWalletId),
						eq(
							polyTraderCurrentPositions.conditionId,
							MISMATCHED_TARGET_CONDITION,
						),
					),
				);
		}
	});

	it("does not hydrate a signer address when the canonical funder is absent", async () => {
		await db
			.update(polyWalletConnections)
			.set({ funderAddress: null })
			.where(eq(polyWalletConnections.billingAccountId, BILLING_ID));
		try {
			expect(await readCopyTargetPositionCohorts(db)).toEqual([]);
		} finally {
			await db
				.update(polyWalletConnections)
				.set({ funderAddress: OUR_WALLET })
				.where(eq(polyWalletConnections.billingAccountId, BILLING_ID));
		}
	});

	it("requires exact condition+token and publishes only complete scoped cohorts", async () => {
		await db.transaction(async (db) => {
			// Other component suites run the global paper-retirement sweep against
			// this shared database. Own this fixture row for the full read/write
			// exercise so that unrelated sweep cannot invalidate its active setup.
			await db
				.update(polyTraderWallets)
				.set({ activeForResearch: true, disabledAt: null })
				.where(eq(polyTraderWallets.id, paperTraderWalletId));
			const cohorts = await readCopyTargetPositionCohorts(db);
			expect(cohorts).toEqual([
				{
					targetWallet: TARGET_WALLET,
					conditions: [CONDITION, ZERO_VALUE_CONDITION],
					exactLocalKeys: [
						{ conditionId: CONDITION, tokenId: LOCAL_TOKEN },
						{ conditionId: ZERO_VALUE_CONDITION, tokenId: ZERO_VALUE_TOKEN },
					],
				},
			]);
			const before = await readFullComparisonCoverageCounts({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: OUR_WALLET,
				connectionKind: "privy_live",
			});
			expect(
				before.find(
					(row) => row.entity === "positions" && row.status === "live",
				),
			).toMatchObject({ eligible: 2, comparable: 1 });
			const paperBefore = await readFullComparisonCoverageCounts({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: PAPER_LOCAL_WALLET,
				connectionKind: "paper",
			});
			console.log(
				JSON.stringify({
					probe: "paper_coverage_fixture",
					paperBefore,
					rows: await db.execute(
						sql`SELECT w.wallet_address,w.kind,w.active_for_research,w.disabled_at,p.condition_id,p.active,p.shares,p.last_observed_at FROM poly_trader_wallets w LEFT JOIN poly_trader_current_positions p ON p.trader_wallet_id=w.id WHERE w.wallet_address=${PAPER_LOCAL_WALLET}`,
					),
				}),
			);
			expect(
				paperBefore.find(
					(row) => row.entity === "positions" && row.status === "live",
				),
			).toMatchObject({ eligible: 1, comparable: 1 });

			const listUserPositionsV2 = vi
				.fn()
				.mockResolvedValueOnce([
					{
						...position(LOCAL_TOKEN),
						currentValue: 0,
						cashPnl: -40,
						percentPnl: -100,
						curPrice: 0,
						redeemable: true,
					},
					position(OPPOSITE_TOKEN),
					{
						...position(ZERO_VALUE_TOKEN, ZERO_VALUE_CONDITION),
						initialValue: 0,
					},
				])
				.mockResolvedValueOnce([]);
			const logger = { info: vi.fn(), warn: vi.fn() };
			const client = {
				listUserPositionsV2,
			} as unknown as PolymarketDataApiClient;
			await db.insert(polyTraderIngestionCursors).values({
				traderWalletId: targetTraderWalletId,
				source: "data-api-positions",
				status: "partial",
				errorMessage: "omission_over_cap",
			});

			const first = await hydrateCopyTargetPositions({
				db,
				client,
				logger: logger as never,
			});
			expect(first).toEqual({ cohorts: 1, conditions: 2, rows: 3, errors: 0 });
			expect(listUserPositionsV2).toHaveBeenLastCalledWith(TARGET_WALLET, {
				conditions: [CONDITION, ZERO_VALUE_CONDITION],
			});
			const cursors = await db
				.select({
					source: polyTraderIngestionCursors.source,
					status: polyTraderIngestionCursors.status,
					lastSuccessAt: polyTraderIngestionCursors.lastSuccessAt,
				})
				.from(polyTraderIngestionCursors)
				.where(
					eq(polyTraderIngestionCursors.traderWalletId, targetTraderWalletId),
				);
			expect(cursors).toEqual(
				expect.arrayContaining([
					{
						source: COPY_TARGET_POSITION_CURSOR_SOURCE,
						status: "ok",
						lastSuccessAt: expect.any(Date),
					},
					{
						source: "data-api-positions",
						status: "partial",
						lastSuccessAt: null,
					},
				]),
			);
			const after = await readFullComparisonCoverageCounts({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: OUR_WALLET,
				connectionKind: "privy_live",
			});
			expect(
				after.find(
					(row) => row.entity === "positions" && row.status === "live",
				),
			).toMatchObject({ eligible: 2, comparable: 2 });
			expect(
				after.find(
					(row) => row.entity === "positions" && row.status === "closed",
				),
			).toMatchObject({ eligible: 1, comparable: 0 });
			const [zeroEntry] = await db
				.select({ costBasisUsdc: polyTraderCurrentPositions.costBasisUsdc })
				.from(polyTraderCurrentPositions)
				.where(
					and(
						eq(polyTraderCurrentPositions.traderWalletId, targetTraderWalletId),
						eq(polyTraderCurrentPositions.conditionId, ZERO_VALUE_CONDITION),
						eq(polyTraderCurrentPositions.tokenId, ZERO_VALUE_TOKEN),
					),
				);
			expect(zeroEntry?.costBasisUsdc).toBe("0.00000000");
			const bounded = await buildBoundedMarketExposureWithCoverage({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: OUR_WALLET,
				connectionKind: "privy_live",
				livePositions: [
					localExecutionPosition({
						conditionId: CONDITION,
						tokenId: LOCAL_TOKEN,
						status: "open",
					}),
					localExecutionPosition({
						conditionId: PAPER_CONDITION,
						tokenId: PAPER_TOKEN,
						status: "open",
					}),
				],
				closedPositions: [
					localExecutionPosition({
						conditionId: ZERO_VALUE_CONDITION,
						tokenId: ZERO_VALUE_TOKEN,
						status: "closed",
					}),
				],
			});
			expect(bounded.positionClassifications).toContainEqual({
				conditionId: CONDITION,
				tokenId: LOCAL_TOKEN,
				status: "live",
				result: "comparable",
			});
			const redeemableLine = bounded.market.groups
				.flatMap((group) => group.lines)
				.find((line) => line.conditionId === CONDITION);
			const exactRedeemableLeg = redeemableLine?.participants
				.filter((participant) => participant.side === "copy_target")
				.flatMap((participant) => [participant.primary, participant.hedge])
				.find((leg) => leg?.tokenId === LOCAL_TOKEN);
			expect(exactRedeemableLeg).toMatchObject({
				costBasisUsdc: 40,
				currentValueUsdc: 0,
				lifecycle: "active",
			});
			expect(bounded.positionClassifications).toContainEqual({
				conditionId: ZERO_VALUE_CONDITION,
				tokenId: ZERO_VALUE_TOKEN,
				status: "closed",
				result: "target_entry_unavailable",
			});
			const zeroEntryLine = bounded.market.groups
				.flatMap((group) => group.lines)
				.find((line) => line.conditionId === ZERO_VALUE_CONDITION);
			expect(zeroEntryLine).toMatchObject({
				targetEntryValueUsdc: null,
				targetValueUsdc: 4,
				edgeGapPct: null,
			});
			expect(
				bounded.market.groups.find((group) =>
					group.lines.some((line) => line.conditionId === ZERO_VALUE_CONDITION),
				)?.targetEntryValueUsdc,
			).toBeNull();

			const disabledAt = new Date();
			await db
				.update(polyCopyTradeTargets)
				.set({ disabledAt })
				.where(eq(polyCopyTradeTargets.billingAccountId, BILLING_ID));
			await db.insert(polyCopyTradeTargets).values({
				billingAccountId: BILLING_ID,
				createdByUserId: USER_ID,
				targetWallet: TARGET_WALLET,
				disabledAt,
			});

			const executionTargets = await dbTargetSource({
				appDb: db as never,
				serviceDb: db as never,
			}).listAllActive();
			expect(
				executionTargets.some(
					(target) => target.billingAccountId === BILLING_ID,
				),
			).toBe(false);
			expect(await readCopyTargetPositionCohorts(db)).toEqual(cohorts);

			const disabledCoverage = await readFullComparisonCoverageCounts({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: OUR_WALLET,
				connectionKind: "privy_live",
			});
			expect(
				disabledCoverage.find(
					(row) => row.entity === "positions" && row.status === "live",
				),
			).toMatchObject({ eligible: 2, comparable: 1, source_ambiguous: false });
			const disabledPaperCoverage = await readFullComparisonCoverageCounts({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: PAPER_LOCAL_WALLET,
				connectionKind: "paper",
			});
			expect(
				disabledPaperCoverage.find(
					(row) => row.entity === "positions" && row.status === "live",
				),
			).toMatchObject({ eligible: 1, comparable: 1, source_ambiguous: false });
			const disabledPreview = await buildBoundedMarketExposureWithCoverage({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: OUR_WALLET,
				connectionKind: "privy_live",
				livePositions: [
					localExecutionPosition({
						conditionId: CONDITION,
						tokenId: LOCAL_TOKEN,
						status: "open",
					}),
					localExecutionPosition({
						conditionId: PAPER_CONDITION,
						tokenId: PAPER_TOKEN,
						status: "open",
					}),
				],
				closedPositions: [],
			});
			expect(disabledPreview.positionClassifications).toContainEqual({
				conditionId: CONDITION,
				tokenId: LOCAL_TOKEN,
				status: "live",
				result: "comparable",
			});
			expect(disabledPreview.positionClassifications).toContainEqual({
				conditionId: PAPER_CONDITION,
				tokenId: PAPER_TOKEN,
				status: "live",
				result: "no_target_position",
			});
			expect(
				disabledPreview.market.groups
					.flatMap((group) => group.lines)
					.find((line) => line.conditionId === CONDITION),
			).toMatchObject({ targetEntryValueUsdc: 45, targetValueUsdc: 4 });
			const disabledTarget = disabledPreview.market.groups
				.flatMap((group) => group.lines)
				.find((line) => line.conditionId === CONDITION)
				?.participants.find(
					(participant) => participant.side === "copy_target",
				);
			expect(disabledTarget?.hedge).toMatchObject({ tokenId: OPPOSITE_TOKEN });

			const omitted = await hydrateCopyTargetPositions({
				db,
				client,
				logger: logger as never,
			});
			expect(omitted).toEqual({
				cohorts: 1,
				conditions: 2,
				rows: 0,
				errors: 0,
			});
			expect(logger.warn).not.toHaveBeenCalled();
			const selectedRows = await db
				.select({
					tokenId: polyTraderCurrentPositions.tokenId,
					active: polyTraderCurrentPositions.active,
				})
				.from(polyTraderCurrentPositions)
				.where(
					and(
						eq(polyTraderCurrentPositions.traderWalletId, targetTraderWalletId),
						eq(polyTraderCurrentPositions.conditionId, CONDITION),
					),
				);
			expect(selectedRows).toEqual(
				expect.arrayContaining([
					{ tokenId: LOCAL_TOKEN, active: false },
					{ tokenId: OPPOSITE_TOKEN, active: false },
				]),
			);
			const afterOmission = await readFullComparisonCoverageCounts({
				db,
				billingAccountId: BILLING_ID,
				walletAddress: OUR_WALLET,
				connectionKind: "privy_live",
			});
			expect(
				afterOmission.find(
					(row) => row.entity === "positions" && row.status === "live",
				),
			).toMatchObject({ eligible: 2, comparable: 0 });
			expect(
				afterOmission.find(
					(row) => row.entity === "positions" && row.status === "closed",
				),
			).toMatchObject({ eligible: 1, comparable: 0 });
			const boundedAfterOmission = await buildBoundedMarketExposureWithCoverage(
				{
					db,
					billingAccountId: BILLING_ID,
					walletAddress: OUR_WALLET,
					connectionKind: "privy_live",
					livePositions: [],
					closedPositions: [
						localExecutionPosition({
							conditionId: ZERO_VALUE_CONDITION,
							tokenId: ZERO_VALUE_TOKEN,
							status: "closed",
						}),
					],
				},
			);
			expect(boundedAfterOmission.positionClassifications).toContainEqual({
				conditionId: ZERO_VALUE_CONDITION,
				tokenId: ZERO_VALUE_TOKEN,
				status: "closed",
				result: "target_entry_unavailable",
			});
			expect(
				boundedAfterOmission.market.groups
					.flatMap((group) => group.lines)
					.find((line) => line.conditionId === ZERO_VALUE_CONDITION),
			).toMatchObject({
				targetEntryValueUsdc: null,
				targetValueUsdc: 4,
			});
			const [unrelated] = await db
				.select({ active: polyTraderCurrentPositions.active })
				.from(polyTraderCurrentPositions)
				.where(
					and(
						eq(polyTraderCurrentPositions.traderWalletId, targetTraderWalletId),
						eq(polyTraderCurrentPositions.conditionId, UNRELATED_CONDITION),
						eq(polyTraderCurrentPositions.tokenId, UNRELATED_TOKEN),
					),
				);
			expect(unrelated?.active).toBe(true);
		});
	});

	it("projects complete Position-gap books monotonically into shared target facts", async () => {
		const newer = positionGapSnapshot({
			snapshotId: `position-gap-newer-${suffix}`,
			updatedAt: "2026-10-09T10:00:00.000Z",
			sharesA: 100,
			includeB: true,
		});
		const first = await persistPositionGapTargetSnapshot({
			db,
			snapshot: newer,
		});
		expect(first).toEqual({
			applied: true,
			positions: 2,
			snapshotId: newer.snapshotId,
		});

		const [wallet] = await db
			.select({ id: polyTraderWallets.id })
			.from(polyTraderWallets)
			.where(eq(polyTraderWallets.walletAddress, POSITION_GAP_WALLET));
		if (!wallet)
			throw new Error("Position-gap target wallet was not persisted");

		try {
			const firstCurrent = await db
				.select({
					conditionId: polyTraderCurrentPositions.conditionId,
					tokenId: polyTraderCurrentPositions.tokenId,
					shares: polyTraderCurrentPositions.shares,
					costBasisUsdc: polyTraderCurrentPositions.costBasisUsdc,
					currentValueUsdc: polyTraderCurrentPositions.currentValueUsdc,
					active: polyTraderCurrentPositions.active,
				})
				.from(polyTraderCurrentPositions)
				.where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id));
			expect(firstCurrent).toEqual(
				expect.arrayContaining([
					{
						conditionId: POSITION_GAP_CONDITION_A,
						tokenId: POSITION_GAP_TOKEN_A,
						shares: "100.00000000",
						costBasisUsdc: "40.00000000",
						currentValueUsdc: "75.00000000",
						active: true,
					},
					{
						conditionId: POSITION_GAP_CONDITION_B,
						tokenId: POSITION_GAP_TOKEN_B,
						shares: "20.00000000",
						costBasisUsdc: "4.00000000",
						currentValueUsdc: "6.00000000",
						active: true,
					},
				]),
			);

			const older = positionGapSnapshot({
				snapshotId: `position-gap-older-${suffix}`,
				updatedAt: "2026-10-09T09:59:00.000Z",
				sharesA: 1,
				includeB: false,
			});
			await expect(
				persistPositionGapTargetSnapshot({ db, snapshot: older }),
			).resolves.toEqual({
				applied: false,
				positions: 1,
				snapshotId: older.snapshotId,
			});
			const afterOlder = await db
				.select({
					tokenId: polyTraderCurrentPositions.tokenId,
					shares: polyTraderCurrentPositions.shares,
					active: polyTraderCurrentPositions.active,
				})
				.from(polyTraderCurrentPositions)
				.where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id));
			expect(afterOlder).toEqual(
				expect.arrayContaining([
					{
						tokenId: POSITION_GAP_TOKEN_A,
						shares: "100.00000000",
						active: true,
					},
					{
						tokenId: POSITION_GAP_TOKEN_B,
						shares: "20.00000000",
						active: true,
					},
				]),
			);

			const latest = positionGapSnapshot({
				snapshotId: `position-gap-latest-${suffix}`,
				updatedAt: "2026-10-09T10:01:00.000Z",
				sharesA: 125,
				includeB: false,
			});
			const inactiveObservedAt = new Date("2026-10-09T09:58:00.000Z");
			await db.insert(polyTraderCurrentPositions).values([
				{
					traderWalletId: wallet.id,
					conditionId: POSITION_GAP_FUTURE_CONDITION,
					tokenId: POSITION_GAP_FUTURE_TOKEN,
					shares: "1.00000000",
					costBasisUsdc: "0.50000000",
					currentValueUsdc: "0.60000000",
					avgPrice: "0.50000000",
					contentHash: `future-${suffix}`,
					lastObservedAt: new Date("2026-10-09T10:02:00.000Z"),
				},
				{
					traderWalletId: wallet.id,
					conditionId: POSITION_GAP_FUTURE_CONDITION,
					tokenId: `${POSITION_GAP_FUTURE_TOKEN}-inactive`,
					active: false,
					shares: "0.00000000",
					costBasisUsdc: "0.00000000",
					currentValueUsdc: "0.00000000",
					avgPrice: "0.00000000",
					contentHash: `inactive-${suffix}`,
					lastObservedAt: inactiveObservedAt,
				},
			]);
			await expect(
				persistPositionGapTargetSnapshot({ db, snapshot: latest }),
			).resolves.toMatchObject({
				applied: true,
				snapshotId: latest.snapshotId,
			});
			const finalCurrent = await db
				.select({
					tokenId: polyTraderCurrentPositions.tokenId,
					shares: polyTraderCurrentPositions.shares,
					active: polyTraderCurrentPositions.active,
					lastObservedAt: polyTraderCurrentPositions.lastObservedAt,
				})
				.from(polyTraderCurrentPositions)
				.where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id));
			expect(finalCurrent).toEqual(
				expect.arrayContaining([
					{
						tokenId: POSITION_GAP_TOKEN_A,
						shares: "125.00000000",
						active: true,
						lastObservedAt: new Date(latest.updatedAtMs),
					},
					{
						tokenId: POSITION_GAP_TOKEN_B,
						shares: "20.00000000",
						active: false,
						lastObservedAt: new Date(latest.updatedAtMs),
					},
					{
						tokenId: POSITION_GAP_FUTURE_TOKEN,
						shares: "1.00000000",
						active: true,
						lastObservedAt: new Date("2026-10-09T10:02:00.000Z"),
					},
					{
						tokenId: `${POSITION_GAP_FUTURE_TOKEN}-inactive`,
						shares: "0.00000000",
						active: false,
						lastObservedAt: inactiveObservedAt,
					},
				]),
			);
			const snapshots = await db
				.select({ tokenId: polyTraderPositionSnapshots.tokenId })
				.from(polyTraderPositionSnapshots)
				.where(eq(polyTraderPositionSnapshots.traderWalletId, wallet.id));
			expect(snapshots).toHaveLength(3);
			const [cursor] = await db
				.select({
					lastSeenAt: polyTraderIngestionCursors.lastSeenAt,
					lastSeenNativeId: polyTraderIngestionCursors.lastSeenNativeId,
					status: polyTraderIngestionCursors.status,
				})
				.from(polyTraderIngestionCursors)
				.where(
					and(
						eq(polyTraderIngestionCursors.traderWalletId, wallet.id),
						eq(
							polyTraderIngestionCursors.source,
							COPY_TARGET_POSITION_CURSOR_SOURCE,
						),
					),
				);
			expect(cursor).toEqual({
				lastSeenAt: new Date(latest.updatedAtMs),
				lastSeenNativeId: latest.snapshotId,
				status: "ok",
			});
		} finally {
			await db
				.delete(polyTraderWallets)
				.where(eq(polyTraderWallets.id, wallet.id));
		}
	});

	it("a newer Position-gap book with the same economics keeps the served values and advances last_observed_at (task.1791071029)", async () => {
		const first = positionGapSnapshot({
			snapshotId: `position-gap-stamp-1-${suffix}`,
			updatedAt: "2026-10-10T10:00:00.000Z",
			sharesA: 100,
			includeB: true,
		});
		await persistPositionGapTargetSnapshot({ db, snapshot: first });
		const [wallet] = await db
			.select({ id: polyTraderWallets.id })
			.from(polyTraderWallets)
			.where(eq(polyTraderWallets.walletAddress, POSITION_GAP_WALLET));
		if (!wallet)
			throw new Error("Position-gap target wallet was not persisted");
		const read = () =>
			db
				.select()
				.from(polyTraderCurrentPositions)
				.where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id))
				.orderBy(polyTraderCurrentPositions.tokenId);
		try {
			const before = await read();
			expect(before).toHaveLength(2);

			const same = positionGapSnapshot({
				snapshotId: `position-gap-stamp-2-${suffix}`,
				updatedAt: "2026-10-10T10:01:00.000Z",
				sharesA: 100,
				includeB: true,
			});
			await expect(
				persistPositionGapTargetSnapshot({ db, snapshot: same }),
			).resolves.toMatchObject({ applied: true });
			const after = await read();
			expect(after).toHaveLength(before.length);
			for (const [i, row] of after.entries()) {
				const prior = before[i];
				// `raw` carries the snapshot's provenance, so it may differ by design.
				expect({
					active: row.active,
					shares: row.shares,
					costBasisUsdc: row.costBasisUsdc,
					currentValueUsdc: row.currentValueUsdc,
					avgPrice: row.avgPrice,
					contentHash: row.contentHash,
				}).toEqual({
					active: prior?.active,
					shares: prior?.shares,
					costBasisUsdc: prior?.costBasisUsdc,
					currentValueUsdc: prior?.currentValueUsdc,
					avgPrice: prior?.avgPrice,
					contentHash: prior?.contentHash,
				});
				expect(row.lastObservedAt).toEqual(new Date(same.updatedAtMs));
			}

			const moved = positionGapSnapshot({
				snapshotId: `position-gap-stamp-3-${suffix}`,
				updatedAt: "2026-10-10T10:02:00.000Z",
				sharesA: 130,
				includeB: true,
			});
			await persistPositionGapTargetSnapshot({ db, snapshot: moved });
			const rewritten = await read();
			expect(
				rewritten.find((row) => row.tokenId === POSITION_GAP_TOKEN_A)?.shares,
			).toBe("130.00000000");
		} finally {
			await db
				.delete(polyTraderWallets)
				.where(eq(polyTraderWallets.id, wallet.id));
		}
	});
});
