// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for `poly_maker_quant_telemetry`, `poly.account.maker-ledger-snapshot.v1`,
 * and `createNodeAiMakerQuantReader` (`story.5043` Task B).
 */

import { randomUUID } from "node:crypto";
import { withTenantScope } from "@cogni/db-client";
import { polyMakerQuantTelemetry } from "@cogni/db-schema/copy-trade";
import { toUserId, userActor } from "@cogni/ids";
import {
	polyAccountReadMakerLedgerSnapshotOperation,
	polyAccountReadMakerRiskExposureOperation,
} from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { createNodeAiMakerQuantReader } from "@/bootstrap/capabilities/maker-quant-node-ai-reader";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	createMakerControlStore,
	createMakerQuantTelemetryStore,
	createMakerRuntimeStateStore,
	createMakerWriter,
} from "@/features/algorithms/market-maker/runtime";
import {
	executeAccountRead,
	makerLedgerSnapshotAccountReadHandler,
	makerRiskExposureAccountReadHandler,
} from "@/features/capability-plane";
import {
	billingAccounts,
	polyAlgorithmControls,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
	polyMarketOutcomes,
	polyWalletConnections,
	users,
} from "@/shared/db/schema";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const DELEGATE = randomUUID();
const STRANGER = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
const WALLET_A = `0x${randomUUID().replaceAll("-", "").padEnd(40, "a")}`;
const WALLET_B = `0x${randomUUID().replaceAll("-", "").padEnd(40, "b")}`;
const BUILD_1 = "a861092b274acfde84ea33c267437fff0746ce8a";
const BUILD_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FAMILY = "poly.market-maker.two-sided";
const hash = (c: string) => `sha256:${c.repeat(64)}`;

const COND_CLEAN = `0x${randomUUID().replaceAll("-", "")}${"1".repeat(32)}`;
const COND_AMBIG = `0x${randomUUID().replaceAll("-", "")}${"2".repeat(32)}`;
const COND_NON_MAKER = `0x${randomUUID().replaceAll("-", "")}${"3".repeat(32)}`;
const COND_DECISION_CONTAM = `0x${randomUUID().replaceAll("-", "")}${"4".repeat(32)}`;

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

describe("poly_maker_quant_telemetry & poly.account.maker-ledger-snapshot.v1", () => {
	const sinceIso = "2026-12-15T00:00:00.000Z";
	const untilIso = "2026-12-15T23:59:59.000Z";

	beforeAll(async () => {
		const seed = getSeedDb();
		await seed.insert(users).values(
			[OWNER_A, OWNER_B, DELEGATE, STRANGER].map((id) => ({
				id,
				name: `mkt-${id}`,
				walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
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
				privyWalletId: `privy-mkt-${account}`,
				address: wallet,
				funderAddress: wallet,
				clobApiKeyCiphertext: Buffer.from("component-test"),
				encryptionKeyId: "component-test",
				custodialConsentAcceptedAt: new Date(),
				custodialConsentActorKind: "user",
				custodialConsentActorId: owner,
			});
		}

		await seed.insert(polyAlgorithmControls).values({
			billingAccountId: ACCOUNT_A,
			environment: "production",
			algorithmId: FAMILY,
			desiredEnabled: 1,
			revision: 1,
			config: {},
			riskStart: new Date("2026-12-15T12:00:00.000Z"),
		});

		await seedAccountGrant(seed, {
			principalId: DELEGATE,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});

		const baseObs = new Date("2026-12-15T14:00:00.000Z");
		const oldPending = new Date(Date.now() - 15 * 60_000);
		await seed.insert(polyCopyTradeFills).values([
			// Live maker filled BUY legs
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: marketMakerTargetId(COND_CLEAN),
				fillId: `fill-clean-a-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_CLEAN}`,
				status: "filled",
				mode: "live",
				price: "0.45",
				shares: "10",
				clientOrderId: randomUUID(),
				observedAt: baseObs,
				algorithmId: FAMILY,
				algorithmVersionId: hash("a"),
				configHash: hash("b"),
				inputSnapshotId: hash("c"),
				assignmentId: "market-maker:production",
				correlationId: "corr-1",
				attributes: { token_id: "101", side: "BUY", size_usdc: "4.5" },
			},
			// Paper maker fill (must be excluded by mode='live')
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: marketMakerTargetId(COND_CLEAN),
				fillId: `fill-paper-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_CLEAN}`,
				status: "filled",
				mode: "paper",
				price: "0.40",
				shares: "50",
				clientOrderId: randomUUID(),
				observedAt: baseObs,
				algorithmId: FAMILY,
				algorithmVersionId: hash("a"),
				configHash: hash("b"),
				inputSnapshotId: hash("c"),
				assignmentId: "market-maker:candidate-a",
				correlationId: "corr-2",
				attributes: { token_id: "101", side: "BUY", size_usdc: "20" },
			},
			// Resting maker open order (counts in maker_open_orders)
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: marketMakerTargetId(COND_CLEAN),
				fillId: `open-1-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_CLEAN}`,
				status: "open",
				orderId: `ord-${randomUUID()}`,
				mode: "live",
				clientOrderId: randomUUID(),
				observedAt: baseObs,
				algorithmId: FAMILY,
				algorithmVersionId: hash("a"),
				configHash: hash("b"),
				inputSnapshotId: hash("c"),
				assignmentId: "market-maker:production",
				correlationId: "corr-3",
				attributes: { token_id: "102", side: "BUY", size_usdc: "5" },
			},
			// Stale >5m pending order with null orderId (excluded by 5m cutoff)
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: marketMakerTargetId(COND_AMBIG),
				fillId: `stale-pending-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_AMBIG}`,
				status: "pending",
				orderId: null,
				mode: "live",
				clientOrderId: randomUUID(),
				createdAt: oldPending,
				observedAt: baseObs,
				algorithmId: FAMILY,
				algorithmVersionId: hash("a"),
				configHash: hash("b"),
				inputSnapshotId: hash("c"),
				assignmentId: "market-maker:production",
				correlationId: "corr-4",
				attributes: { token_id: "201", side: "BUY", size_usdc: "5" },
			},
			// Maker fill on COND_AMBIG for Carve-out 1 check
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: marketMakerTargetId(COND_AMBIG),
				fillId: `fill-ambig-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_AMBIG}`,
				status: "filled",
				mode: "live",
				price: "0.52",
				shares: "10",
				clientOrderId: randomUUID(),
				observedAt: baseObs,
				algorithmId: FAMILY,
				algorithmVersionId: hash("a"),
				configHash: hash("b"),
				inputSnapshotId: hash("c"),
				assignmentId: "market-maker:production",
				correlationId: "corr-5",
				attributes: { token_id: "201", side: "BUY", size_usdc: "5.2" },
			},
			// Non-maker fill without nonExecutionProven (writer guard flags COND_NON_MAKER)
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: randomUUID(),
				fillId: `nonmaker-exec-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_NON_MAKER}`,
				status: "filled",
				mode: "live",
				price: "0.6",
				shares: "5",
				clientOrderId: randomUUID(),
				observedAt: baseObs,
				algorithmId: "poly.copy-mirror.position-gap",
				algorithmVersionId: hash("d"),
				configHash: hash("e"),
				inputSnapshotId: hash("f"),
				assignmentId: "copy:1",
				correlationId: "corr-6",
				attributes: { token_id: "301", side: "BUY", size_usdc: "3" },
			},
			// Non-maker fill WITH nonExecutionProven (must NOT contaminate)
			{
				billingAccountId: ACCOUNT_A,
				createdByUserId: OWNER_A,
				targetId: randomUUID(),
				fillId: `nonmaker-proven-${randomUUID()}`,
				marketId: `prediction-market:polymarket:${COND_CLEAN}`,
				status: "error",
				orderId: null,
				mode: "live",
				clientOrderId: randomUUID(),
				observedAt: baseObs,
				algorithmId: "poly.copy-mirror.position-gap",
				algorithmVersionId: hash("d"),
				configHash: hash("e"),
				inputSnapshotId: hash("f"),
				assignmentId: "copy:1",
				correlationId: "corr-7",
				attributes: {
					token_id: "101",
					side: "BUY",
					size_usdc: "0",
					filled_size_usdc: "0",
					non_execution_proof: {
						source: "executor_authorize_denied",
						observed_at: baseObs.toISOString(),
						reason: "cap",
					},
				},
			},
		]);

		await seed.insert(polyCopyTradeDecisions).values({
			billingAccountId: ACCOUNT_A,
			createdByUserId: OWNER_A,
			targetId: randomUUID(),
			fillId: `dec-nonmaker-${randomUUID()}`,
			outcome: "placed",
			intent: {
				market_id: `prediction-market:polymarket:${COND_DECISION_CONTAM}`,
			},
			decidedAt: baseObs,
			mode: "live",
			algorithmId: "poly.late-settle",
			algorithmVersionId: hash("a"),
			configHash: hash("b"),
			inputSnapshotId: hash("c"),
			assignmentId: "late-settle:1",
			correlationId: "corr-8",
		});

		await seed.insert(polyMarketOutcomes).values([
			{
				conditionId: COND_CLEAN,
				tokenId: "101",
				outcome: "winner",
				updatedAt: baseObs,
			},
			{
				conditionId: COND_AMBIG.toLowerCase(),
				tokenId: "201",
				outcome: "winner",
				updatedAt: baseObs,
			},
			{
				conditionId: COND_AMBIG.toUpperCase().replace("0X", "0x"),
				tokenId: "201",
				outcome: "loser",
				updatedAt: new Date(baseObs.getTime() + 1000),
			},
		]);
	});

	afterAll(async () => {
		vi.useRealTimers();
		const seed = getSeedDb();
		await deleteAccountGrants(seed, [ACCOUNT_A, ACCOUNT_B]);
		await seed
			.delete(polyMakerQuantTelemetry)
			.where(eq(polyMakerQuantTelemetry.billingAccountId, ACCOUNT_A));
	});

	it("serializes handover against same-revision halt and condition writes and isolates interrupted risk decisions", async () => {
		const db = getSeedDb();
		const key = {
			billingAccountId: ACCOUNT_A,
			environment: "production",
			algorithmId: FAMILY,
		};
		const generation = () => {
			const writer = createMakerWriter(db, key.environment, () => true);
			const control = createMakerControlStore(db, db, writer.id);
			const state = createMakerRuntimeStateStore(db, db, writer.id);
			const claim = () =>
				writer.ownedControls(async () =>
					(await control.listMakerControls(key.environment)).filter(
						(row) => row.billingAccountId === ACCOUNT_A,
					),
				);
			return { writer, control, state, claim };
		};
		const row = {
			...key,
			conditionId: COND_CLEAN,
			controlRevision: 1,
			configHash: hash("a"),
			plannerDigest: hash("b"),
			phase: "active" as const,
			expiresAt: new Date(Date.now() + 60_000),
		};
		const halt = {
			revision: 1,
			reason: "night_loss_stop",
			nightStartMs: 1_700_000_000_000,
			riskStartMs: null,
			lossBudgetUsd: 50,
			nightLossStopUsd: 15,
		};
		const old = generation();
		expect(await old.claim()).toMatchObject([{ handoverUnconfirmed: false }]);
		await old.state.upsertCondition(row);
		await old.writer.retire();
		const next = generation();
		expect(await next.claim()).toMatchObject([{ handoverUnconfirmed: false }]);
		await next.control.setHaltState(key, halt);
		await next.state.upsertCondition({ ...row, phase: "spent" });
		await expect(
			old.control.setHaltState(key, { ...halt, reason: null }),
		).rejects.toThrow("maker_state_write_unconfirmed");
		await expect(old.state.upsertCondition(row)).rejects.toThrow(
			"maker_state_write_unconfirmed",
		);
		await expect(old.state.clearActiveForAccount(row)).rejects.toThrow(
			"maker_state_write_unconfirmed",
		);
		expect(await next.control.getObservation(key)).toMatchObject({
			haltReason: halt.reason,
			haltNightLossStopUsd: 15,
		});
		expect(await next.state.loadState(row)).toMatchObject([{ phase: "spent" }]);
		// Ordinary crashes recover durable state without confusing a stale
		// writer identity for a lost risk decision.
		const token = randomUUID();
		await next.control.beginRiskCheck(key, 1, token, 50);
		await expect(
			next.control.finishRiskCheck(key, randomUUID()),
		).rejects.toThrow();
		await next.control.finishRiskCheck(key, token);
		const third = generation();
		expect(await third.claim()).toMatchObject([
			{ handoverUnconfirmed: false, haltReason: halt.reason },
		]);
		await next.writer.retire();
		await expect(next.state.upsertCondition(row)).rejects.toThrow(
			"maker_state_write_unconfirmed",
		);
		await expect(
			next.control.setHaltState(key, { ...halt, reason: null }),
		).rejects.toThrow("maker_state_write_unconfirmed");
		const interrupted = randomUUID();
		await third.control.beginRiskCheck(key, 1, interrupted, 50);
		const fourth = generation();
		expect(await fourth.claim()).toMatchObject([{ handoverUnconfirmed: true }]);
		await expect(
			third.control.finishRiskCheck(key, interrupted),
		).rejects.toThrow();
		const changePolicy = (budget: number, inherited: string) =>
			db
				.update(polyAlgorithmControls)
				.set({
					config: { risk: { lossBudgetUsd: budget } },
					makerRiskCheck: { token: interrupted, budget: 50, inherited },
				})
				.where(eq(polyAlgorithmControls.billingAccountId, ACCOUNT_A));
		await changePolicy(75, "2099-01-01T00:00:00Z");
		expect(await fourth.control.repairHandover(key, 1)).toBe(false);
		await changePolicy(50, "2000-01-01T00:00:00Z");
		expect(await fourth.control.repairHandover(key, 1)).toBe(false);
		await changePolicy(75, "2000-01-01T00:00:00Z");
		expect(await third.control.repairHandover(key, 1)).toBe(false);
		expect(await fourth.control.repairHandover(key, 2)).toBe(false);
		expect(await fourth.control.repairHandover(key, 1)).toBe(true);
		expect(await fourth.claim()).toMatchObject([
			{ handoverUnconfirmed: false, haltReason: halt.reason },
		]);
		await db
			.update(polyAlgorithmControls)
			.set({ config: {} })
			.where(eq(polyAlgorithmControls.billingAccountId, ACCOUNT_A));
		await fourth.writer.retire();
	});
	it("enforces disjoint serviceDb upserts, post-restart <20 numeric guard, and RLS SELECT isolation", async () => {
		const seed = getSeedDb();
		const store = createMakerQuantTelemetryStore(seed);
		const nightStartMs = Date.parse("2026-12-15T12:00:00.000Z");

		// 1. Write 25-sample cancel row + markout breach row
		await store.upsertCancelTelemetry({
			billingAccountId: ACCOUNT_A,
			environment: "production",
			buildSha: BUILD_1,
			sampleCount: 25,
			censoredCount: 1,
			p50Ms: 120,
			p95Ms: 450,
			observedAt: new Date("2026-12-15T14:00:00.000Z"),
			nightStartMs,
		});
		await store.upsertMarkoutBreachTelemetry({
			billingAccountId: ACCOUNT_A,
			environment: "production",
			nightStartMs,
			buildSha: BUILD_1,
			reason: "adverse_markout_60s",
			observedAt: new Date("2026-12-15T14:05:00.000Z"),
		});

		// 2. Restart with <20 samples on same build & same night -> preserve 4 numeric cancel cols + breach cols
		await store.upsertCancelTelemetry({
			billingAccountId: ACCOUNT_A,
			environment: "production",
			buildSha: BUILD_1,
			sampleCount: 4,
			censoredCount: 0,
			p50Ms: null,
			p95Ms: null,
			observedAt: new Date("2026-12-15T14:15:00.000Z"),
			nightStartMs,
		});

		const [afterRestart] = await seed
			.select()
			.from(polyMakerQuantTelemetry)
			.where(eq(polyMakerQuantTelemetry.billingAccountId, ACCOUNT_A));
		expect(afterRestart?.cancelSampleCount).toBe(25);
		expect(afterRestart?.cancelCensoredCount).toBe(1);
		expect(afterRestart?.cancelP50Ms).toBe(120);
		expect(afterRestart?.cancelP95Ms).toBe(450);
		expect(afterRestart?.markoutBreachBuildSha).toBe(BUILD_1);

		// 3. New build resets count
		await store.upsertCancelTelemetry({
			billingAccountId: ACCOUNT_A,
			environment: "production",
			buildSha: BUILD_2,
			sampleCount: 3,
			censoredCount: 0,
			p50Ms: null,
			p95Ms: null,
			observedAt: new Date("2026-12-15T14:20:00.000Z"),
			nightStartMs,
		});
		const [afterNewBuild] = await seed
			.select()
			.from(polyMakerQuantTelemetry)
			.where(eq(polyMakerQuantTelemetry.billingAccountId, ACCOUNT_A));
		expect(afterNewBuild?.cancelBuildSha).toBe(BUILD_2);
		expect(afterNewBuild?.cancelSampleCount).toBe(3);
		expect(afterNewBuild?.markoutBreachReason).toBe("adverse_markout_60s");

		// Restore BUILD_1 for snapshot test
		await store.upsertCancelTelemetry({
			billingAccountId: ACCOUNT_A,
			environment: "production",
			buildSha: BUILD_1,
			sampleCount: 25,
			censoredCount: 1,
			p50Ms: 120,
			p95Ms: 450,
			observedAt: new Date("2026-12-15T14:30:00.000Z"),
			nightStartMs,
		});

		// 4. RLS SELECT check on appDb
		const appDb = getAppDb();
		const ownerRows = await withTenantScope(
			appDb,
			userActor(toUserId(OWNER_A)),
			(tx) => tx.select().from(polyMakerQuantTelemetry),
		);
		expect(ownerRows).toHaveLength(1);

		const delegateRows = await withTenantScope(
			appDb,
			userActor(toUserId(DELEGATE)),
			(tx) => tx.select().from(polyMakerQuantTelemetry),
		);
		expect(delegateRows).toHaveLength(1);

		const strangerRows = await withTenantScope(
			appDb,
			userActor(toUserId(STRANGER)),
			(tx) => tx.select().from(polyMakerQuantTelemetry),
		);
		expect(strangerRows).toHaveLength(0);
	});

	it("runs poly.account.maker-ledger-snapshot.v1 via executeAccountRead & createNodeAiMakerQuantReader", async () => {
		const appDb = getAppDb();
		const callAs = (principalId: string, accountId = ACCOUNT_A) =>
			executeAccountRead({
				db: appDb,
				ctx: {
					log,
					reqId: randomUUID(),
					traceId: randomUUID(),
					routeId: "test.maker_ledger_snapshot",
					clock: { now: () => new Date().toISOString() },
				},
				operation: polyAccountReadMakerLedgerSnapshotOperation,
				principalId,
				rawInput: {
					billing_account_id: accountId,
					since: sinceIso,
					until: untilIso,
				},
				eventName: "feature.poly_account.maker_ledger_snapshot.complete",
				handler: makerLedgerSnapshotAccountReadHandler("production"),
			});

		const ownerRes = await callAs(OWNER_A);
		const delegateRes = await callAs(DELEGATE);
		const strangerRes = await callAs(STRANGER);
		expect(ownerRes.status).toBe("ok");
		expect(delegateRes.status).toBe("ok");
		expect(strangerRes.status).toBe("denied");
		if (ownerRes.status !== "ok") return;

		// Excludes paper fills: only 10 shares at 0.45 on COND_CLEAN + 10 shares on COND_AMBIG
		const cleanLeg = ownerRes.data.legs.find(
			(l) => l.condition_id === COND_CLEAN.toLowerCase(),
		);
		expect(cleanLeg).toMatchObject({
			shares: 10,
			notional_usd: 4.5,
			fills_count: 1,
		});
		// Only open resting maker order counts (stale >5m pending order excluded)
		expect(ownerRes.data.maker_open_orders).toBe(1);
		// Carve-out 1 outcome + identity_ambiguous
		expect(
			ownerRes.data.outcomes.find(
				(o) => o.condition_id === COND_CLEAN.toLowerCase(),
			),
		).toMatchObject({ outcome: "winner", identity_ambiguous: false });
		expect(
			ownerRes.data.outcomes.find(
				(o) => o.condition_id === COND_AMBIG.toLowerCase(),
			),
		).toMatchObject({ identity_ambiguous: true });
		// Writer guard includes non-maker exec fill & placed decision, excludes nonExecutionProven fill
		expect(ownerRes.data.writer_guard.status).toBe("applied");
		expect(ownerRes.data.writer_guard.non_maker_fill_conditions).toContain(
			COND_NON_MAKER.toLowerCase(),
		);
		expect(ownerRes.data.writer_guard.non_maker_fill_conditions).not.toContain(
			COND_CLEAN.toLowerCase(),
		);
		expect(ownerRes.data.writer_guard.non_maker_decision_conditions).toContain(
			COND_DECISION_CONTAM.toLowerCase(),
		);
		expect(ownerRes.data.telemetry?.cancel_p95_ms).toBe(450);

		// NODE_AI_PRINCIPAL_ID requires grant
		const reader = createNodeAiMakerQuantReader({ db: () => appDb, log });
		const deniedNodeAi = await reader({
			environment: "production",
			since: sinceIso,
			until: untilIso,
			buildSha: BUILD_1,
		});
		expect(deniedNodeAi.status).toBe("authority_unavailable");

		await seedAccountGrant(getSeedDb(), {
			principalId: NODE_AI_PRINCIPAL_ID,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		});
		const okNodeAi = await reader({
			environment: "production",
			since: sinceIso,
			until: untilIso,
			buildSha: BUILD_1,
		});
		expect(okNodeAi.status).toBe("ok");
		if (okNodeAi.status === "ok") {
			expect(okNodeAi.accountId).toBe(ACCOUNT_A);
			expect(okNodeAi.snapshot.maker_open_orders).toBe(1);
		}
	});

	it("reads condition-scoped risk windows with account authorization and ledger cost semantics", async () => {
		const seed = getSeedDb();
		const condition = `0x${"a".repeat(64)}`;
		const other = `0x${"b".repeat(64)}`;
		const overflow = `0x${"c".repeat(64)}`;
		const prefix = "prediction-market:polymarket:";
		await seed
			.update(polyAlgorithmControls)
			.set({
				riskStart: new Date("2026-12-15T00:00:00Z"),
				config: {
					market: { kind: "condition", conditionId: condition },
					config: {
						pairSum: 0.98,
						levels: 1,
						sizeShares: 5,
						maxSpreadCents: 5,
						inventoryCapShares: 100,
						marketCapUsd: 100,
						realizedLegCap: true,
					},
					maxMarkets: 1,
					risk: {
						nightLossStopUsd: 10,
						lossBudgetUsd: 20,
						maxOpenCostUsd: 100,
					},
				},
			})
			.where(eq(polyAlgorithmControls.billingAccountId, ACCOUNT_A));
		const wrongScope = randomUUID();
		const revoked = randomUUID();
		await seed.insert(users).values(
			[wrongScope, revoked].map((id) => ({
				id,
				name: `risk-${id}`,
				walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
			})),
		);
		await seedAccountGrant(seed, {
			principalId: wrongScope,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			scope: "research:run",
		});
		await seedAccountGrant(seed, {
			principalId: revoked,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			revokedAt: new Date(),
		});
		await seedAccountGrant(seed, {
			principalId: OWNER_B,
			accountId: ACCOUNT_A,
			approvedBy: OWNER_A,
			expiresAt: new Date("2099-01-01"),
		});
		const row = (
			marketId: string,
			token: string | null,
			shares: string,
			price: string,
			cost: string,
			createdAt: string,
			account = ACCOUNT_A,
			owner = OWNER_A,
		) => ({
			billingAccountId: account,
			createdByUserId: owner,
			targetId: marketMakerTargetId(condition),
			fillId: randomUUID(),
			marketId,
			status: "canceled" as const,
			positionLifecycle: "closed",
			mode: "live" as const,
			price,
			shares,
			clientOrderId: randomUUID(),
			observedAt: new Date("2026-12-14T00:00:00Z"),
			createdAt: new Date(createdAt),
			algorithmId: FAMILY,
			algorithmVersionId: hash("a"),
			configHash: hash("b"),
			inputSnapshotId: hash("c"),
			assignmentId: "market-maker:production",
			correlationId: "risk-test",
			attributes: {
				token_id: token,
				filled_size_usdc: cost,
				condition_id: other,
				outcome: "same label",
			},
		});
		await seed
			.insert(polyCopyTradeFills)
			.values([
				row(
					prefix + condition,
					"one",
					"2",
					"0.5",
					"1.3",
					"2026-12-15T10:00:00Z",
				),
				row(
					prefix + condition,
					"one",
					"3",
					"0.4",
					"invalid",
					"2026-12-15T12:00:00Z",
				),
				row(
					condition.toUpperCase().replace("0X", "0x"),
					null,
					"4",
					"0.25",
					"0.8",
					"2026-12-15T14:00:00Z",
				),
				row(
					prefix + condition,
					"zero",
					"0",
					"0.5",
					"0",
					"2026-12-15T14:00:00Z",
				),
				row(
					prefix + condition,
					"old",
					"50",
					"0.5",
					"25",
					"2026-12-14T23:59:59Z",
				),
				row(
					prefix + other,
					"other-token",
					"9",
					"0.5",
					"4.5",
					"2026-12-15T14:00:00Z",
				),
				row(
					prefix + condition,
					"other-account",
					"90",
					"0.5",
					"45",
					"2026-12-15T14:00:00Z",
					ACCOUNT_B,
					OWNER_B,
				),
				...Array.from({ length: 17 }, (_, i) =>
					row(
						prefix + overflow,
						`overflow-${i}`,
						"1",
						"0.5",
						"0.5",
						"2026-12-15T14:00:00Z",
					),
				),
			]);
		const defaultHandler = makerRiskExposureAccountReadHandler("production");
		const call = (
			principalId: string,
			accountId: string,
			conditionId: string,
			now = "2026-12-15T15:00:00.000Z",
			extra: Record<string, unknown> = {},
			handler = defaultHandler,
		) =>
			executeAccountRead({
				db: getAppDb(),
				ctx: {
					log,
					reqId: randomUUID(),
					traceId: randomUUID(),
					routeId: "test.maker_risk_exposure",
					clock: { now: () => now },
				},
				operation: polyAccountReadMakerRiskExposureOperation,
				principalId,
				rawInput: {
					billing_account_id: accountId,
					condition_id: conditionId,
					...extra,
				},
				eventName: "feature.poly_account.maker_risk_exposure.complete",
				handler,
			});
		vi.setSystemTime(new Date("2026-12-15T15:00:00.000Z"));
		const result = await call(OWNER_B, ACCOUNT_A, condition);
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		expect(result.data).toMatchObject({
			risk_start: "2026-12-15T00:00:00.000Z",
			night_start: "2026-12-15T12:00:00.000Z",
			control_revision: 1,
		});
		expect(result.data.total).toEqual(
			expect.arrayContaining([
				{
					market_id: prefix + condition,
					token_id: "one",
					executed_shares: 5,
					executed_usdc: 2.5,
				},
				{
					market_id: condition.toUpperCase().replace("0X", "0x"),
					token_id: null,
					executed_shares: 4,
					executed_usdc: 0.8,
				},
			]),
		);
		expect(result.data.total).toHaveLength(2);
		expect(result.data.night).toEqual(
			expect.arrayContaining([
				{
					market_id: prefix + condition,
					token_id: "one",
					executed_shares: 3,
					executed_usdc: 1.2,
				},
				{
					market_id: condition.toUpperCase().replace("0X", "0x"),
					token_id: null,
					executed_shares: 4,
					executed_usdc: 0.8,
				},
			]),
		);
		expect(result.data.night).toHaveLength(2);
		expect(await call(OWNER_B, ACCOUNT_A, condition)).toEqual(result);
		expect((await call(STRANGER, ACCOUNT_A, condition)).status).toBe("denied");
		expect(
			(
				await call(OWNER_A, ACCOUNT_A, condition, undefined, {
					since: "2020-01-01",
				})
			).status,
		).toBe("invalid_input");
		expect((await call(wrongScope, ACCOUNT_A, condition)).status).toBe(
			"denied",
		);
		expect((await call(revoked, ACCOUNT_A, condition)).status).toBe("denied");
		expect((await call(OWNER_B, ACCOUNT_B, condition)).status).toBe(
			"unavailable",
		);
		const [control] = await seed
			.select()
			.from(polyAlgorithmControls)
			.where(eq(polyAlgorithmControls.billingAccountId, ACCOUNT_A));
		if (!control) throw new Error("missing fixture control");
		await seed
			.insert(polyAlgorithmControls)
			.values({ ...control, billingAccountId: ACCOUNT_B });
		const own = await call(OWNER_B, ACCOUNT_B, condition);
		expect(own.status).toBe("ok");
		if (own.status === "ok")
			expect(own.data.total).toEqual([
				{
					market_id: prefix + condition,
					token_id: "other-account",
					executed_shares: 90,
					executed_usdc: 45,
				},
			]);
		vi.setSystemTime(new Date("2026-12-15T11:00:00.000Z"));
		const beforeNoon = await call(OWNER_A, ACCOUNT_A, condition);
		expect(beforeNoon.status).toBe("ok");
		if (beforeNoon.status === "ok") {
			expect(beforeNoon.data.night_start).toBe("2026-12-15T00:00:00.000Z");
			expect(beforeNoon.data.night).toEqual(beforeNoon.data.total);
		}
		vi.setSystemTime(new Date("2026-12-15T15:00:00.000Z"));
		expect((await call(OWNER_A, ACCOUNT_A, overflow)).status).toBe(
			"unavailable",
		);
		expect((await call(OWNER_A, ACCOUNT_A, "bad")).status).toBe(
			"invalid_input",
		);
		const empty = await call(OWNER_A, ACCOUNT_A, `0x${"d".repeat(64)}`);
		expect(empty.status).toBe("ok");
		if (empty.status === "ok")
			expect([empty.data.total, empty.data.night]).toEqual([[], []]);
		// Pin the app transaction's snapshot, then commit a concurrent fill before
		// the handler reads either window. Both groups must use that snapshot.
		const concurrentHandler: typeof defaultHandler = async (
			tx,
			input,
			accountId,
		) => {
			await tx.execute(sql`SELECT 1 FROM poly_copy_trade_fills LIMIT 1`);
			await seed
				.insert(polyCopyTradeFills)
				.values(
					row(
						prefix + condition,
						"concurrent",
						"7",
						"0.5",
						"3.5",
						"2026-12-15T14:00:00Z",
					),
				);
			return defaultHandler(tx, input, accountId);
		};
		const concurrent = await call(
			OWNER_A,
			ACCOUNT_A,
			condition,
			undefined,
			{},
			concurrentHandler,
		);
		expect(concurrent.status).toBe("ok");
		if (concurrent.status === "ok") {
			expect(concurrent.data.total).toEqual(result.data.total);
			expect(concurrent.data.night).toEqual(result.data.night);
		}
		const afterInsert = await call(OWNER_A, ACCOUNT_A, condition);
		expect(afterInsert.status).toBe("ok");
		if (afterInsert.status === "ok")
			expect(afterInsert.data.night).toContainEqual({
				market_id: prefix + condition,
				token_id: "concurrent",
				executed_shares: 7,
				executed_usdc: 3.5,
			});

		// A real lock forces the handler's statement timeout, then a later retry succeeds.
		let locked!: () => void;
		let release!: () => void;
		const acquired = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const locker = seed.transaction(async (tx) => {
			await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
			await tx.execute(
				sql`LOCK TABLE poly_copy_trade_fills IN ACCESS EXCLUSIVE MODE`,
			);
			locked();
			await hold;
		});
		await Promise.race([
			acquired,
			locker.then(() => {
				throw new Error("lock transaction ended before acquisition");
			}),
		]);
		try {
			expect((await call(OWNER_A, ACCOUNT_A, condition)).status).toBe(
				"unavailable",
			);
		} finally {
			release();
			await locker;
		}
		expect((await call(OWNER_A, ACCOUNT_A, condition)).status).toBe("ok");
		const otherResult = await call(OWNER_A, ACCOUNT_A, other);
		expect(otherResult.status).toBe("ok");
		if (otherResult.status === "ok")
			expect(otherResult.data.total).toEqual([
				{
					market_id: prefix + other,
					token_id: "other-token",
					executed_shares: 9,
					executed_usdc: 4.5,
				},
			]);
	});
});
