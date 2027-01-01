// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/macro-parity-runtime`
 * Purpose: Unit tests for `poly.macro-parity` Slice 2: runtime decision
 *   composer (`maker_only` dynamic-cancel + `diagnostic_cross` FOK tagging +
 *   fail-closed refusal when `allowDiagnosticCross === false`), lane guard/event
 *   caps, control-runtime isolation, scanner classification/array guard/CLOB `fd`
 *   cache, contract registration, and 2-layer production hard-block in
 *   `algorithm-control-handler.ts` (`story.5078` / `subtask.5026`).
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	MACRO_PARITY_ALGORITHM_ID,
	MacroParityControlPolicySchema,
	PolyAccountAlgorithmsApplyInputSchema,
	PolyAlgorithmSlateSchema,
} from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	classifyPolyMacroSeries,
	createCachedClobFeeDescriptorReader,
	createMacroParityScannerService,
	createMacroParityUniverseSource,
	parsePolyMacroEventYm,
} from "@/bootstrap/macro-parity-scanner";
import { DEFAULT_MACRO_PARITY_CONFIG } from "@/features/algorithms/macro-parity";
import {
	createMacroParityRuntime,
	MACRO_PARITY_PLANNER_DIGEST,
	type MacroParityMarketFacts,
	startMacroParityControlRuntime,
	startMacroParityLane,
} from "@/features/algorithms/macro-parity/runtime";
import type { AssignmentRiskGuard } from "@/features/assignment-guards";
import { createAlgorithmApplyHandler } from "@/features/capability-plane/algorithm-control-handler";
import {
	isSelfManagedQuoteAlgorithmId,
	type OrderLedger,
} from "@/features/trading";
import { lightLegTakeIntent } from "@/features/trading/light-leg-take-intent";
import {
	ALLOWED_QUOTE_POSITION_BRANCHES,
	MACRO_PARITY_QUOTE_ALGORITHM_ID,
} from "@/features/trading/order-ledger.types";
import {
	macroParityTargetId,
	marketMakerTargetId,
	metarLockTargetId,
	rewardsMakerTargetId,
	weatherParityTargetId,
} from "@/shared/util/poly-target-id";

const NOW = Date.parse("2026-12-30T15:00:00.000Z");
const CLOSE = NOW + 10 * 24 * 3_600_000;
const COND_ID = `0x${"b".repeat(64)}`;
const IMPL_REV = "0123456789abcdef0123456789abcdef01234567";

function createTestLogger() {
	const info: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
	const warn: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
	const logger: LoggerPort = {
		info(fields, msg) {
			info.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		warn(fields, msg) {
			warn.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		error(fields, msg) {
			warn.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		debug() {},
		child() {
			return logger;
		},
	};
	return { logger, info, warn };
}

function baseFacts(
	overrides: Partial<MacroParityMarketFacts> = {},
): MacroParityMarketFacts {
	return {
		conditionId: COND_ID,
		eventId: "ev-cpi-2027-01",
		eventSlug: "january-inflation-us-annual-2027",
		bracketLabel: "2.6%",
		seriesTicker: "KXCPIYOY",
		bracket: { op: "eq", lo10: 26, hi10: 26 },
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.01,
		minOrderShares: 5,
		polyCloseUtcMs: CLOSE,
		kalshiCloseUtcMs: CLOSE,
		referenceCurve: {
			seriesTicker: "KXCPIYOY",
			eventTicker: "KXCPIYOY-27JAN",
			strikes: [
				{ k10: 25, yesBid: 0.68, yesAsk: 0.72 },
				{ k10: 26, yesBid: 0.43, yesAsk: 0.47 },
			],
			observedAtMs: NOW - 10_000,
			receiptAtMs: NOW - 5_000,
		},
		feeDescriptor: { r: 0.01, e: 1, to: true },
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		yesBook: {
			bestBid: 0.16,
			bestAsk: 0.18,
			bestBidShares: 40,
			bestAskShares: 12,
		},
		noBook: {
			bestBid: 0.82,
			bestAsk: 0.84,
			bestBidShares: 40,
			bestAskShares: 40,
		},
		yesBookObservedAtMs: NOW - 1_000,
		noBookObservedAtMs: NOW - 1_000,
		...overrides,
	};
}

function makePolicy(
	configOverrides: Record<string, unknown> = {},
	market:
		| { kind: "macro_parity_ranked_universe"; version?: string }
		| { kind: "condition"; conditionId: string } = {
		kind: "macro_parity_ranked_universe",
	},
) {
	return MacroParityControlPolicySchema.parse({
		market,
		config: configOverrides,
		maxMarkets: 4,
		risk: {
			nightLossStopUsd: 50,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 200,
			maxMarketCostUsd: 50,
			maxEventCostUsd: 75,
		},
	});
}

function makeGuard(
	overrides: Partial<AssignmentRiskGuard> = {},
): AssignmentRiskGuard {
	return {
		refuseBeforeRead: () => null,
		read: async () =>
			({
				openCostUsd: 0,
				realizedPnlUsd: 0,
				unrealizedPnlUsd: 0,
				dailyLossUsd: 0,
				eventGroupByKey: {},
			}) as Awaited<ReturnType<AssignmentRiskGuard["read"]>>,
		readingArrived: () => ({ kind: "admit" }),
		readFailed: () => ({ kind: "hold", reason: "read_failed" }),
		recordHalt: () => {},
		haltReason: () => null,
		slotCapUsd: (cap) => cap,
		...overrides,
	};
}

describe("macro-parity contracts, target IDs, and ledger constants", () => {
	it("registers poly.macro-parity cleanly with disjoint targetId and 20 ABSENT_IS_OLD defaults", () => {
		expect(MACRO_PARITY_ALGORITHM_ID).toBe("poly.macro-parity");
		expect(MACRO_PARITY_QUOTE_ALGORITHM_ID).toBe("poly.macro-parity");
		expect(isSelfManagedQuoteAlgorithmId("poly.macro-parity")).toBe(true);
		expect(ALLOWED_QUOTE_POSITION_BRANCHES.has("macro_parity_maker")).toBe(
			true,
		);
		expect(ALLOWED_QUOTE_POSITION_BRANCHES.has("macro_parity_exit")).toBe(true);

		const target = macroParityTargetId(COND_ID);
		expect(target).not.toBe(marketMakerTargetId(COND_ID));
		expect(target).not.toBe(rewardsMakerTargetId(COND_ID));
		expect(target).not.toBe(metarLockTargetId(COND_ID));
		expect(target).not.toBe(weatherParityTargetId(COND_ID));

		const policy = makePolicy();
		expect(policy.config).toEqual(DEFAULT_MACRO_PARITY_CONFIG);
		expect(Object.keys(policy.config)).toHaveLength(20);
		expect(
			PolyAccountAlgorithmsApplyInputSchema.safeParse({
				billing_account_id: "acct-1",
				algorithm_id: "poly.macro-parity",
				action: "configure",
				expected_revision: 0,
				idempotency_key: "idem-1",
				config: policy,
			}).success,
		).toBe(true);
		expect(
			MacroParityControlPolicySchema.safeParse({
				...policy,
				config: { ...policy.config, maxEntryPrice: 0.96 },
			}).success,
		).toBe(false);
		expect(
			MacroParityControlPolicySchema.safeParse({
				...policy,
				config: { ...policy.config, minEdgeCents: 2, cancelEdgeCents: 3 },
			}).success,
		).toBe(false);
		expect(
			MacroParityControlPolicySchema.safeParse({
				...policy,
				maxMarkets: 33,
			}).success,
		).toBe(false);
	});
});

describe("createMacroParityRuntime maker_only and diagnostic_cross", () => {
	it("emits passive post-only orders in maker_only, deduplicates matching resting, and dynamically cancels via frameCancels", async () => {
		let facts = baseFacts();
		const targetId = macroParityTargetId(COND_ID);
		const runtime = createMacroParityRuntime({
			assignment: {
				assignmentId: "macro-parity:staging",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_ID,
				yesTokenId: "yes-1",
				noTokenId: "no-1",
				config: { ...DEFAULT_MACRO_PARITY_CONFIG, executionMode: "maker_only" },
			},
			targetId,
			implementationRevision: IMPL_REV,
			plannerDigest: MACRO_PARITY_PLANNER_DIGEST,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			slotCapacityUsd: () => 100,
			now: () => NOW,
		});

		await runtime.refreshAccount();
		const entry = await runtime.decide({
			nowMs: NOW,
			correlationId: "corr-1",
			ownOrders: [],
			ownFills: [],
		});
		expect(entry.status).toBe("ready");
		expect(entry.reason).toBe("entry_quote_placed");
		expect(entry.quoting).toBe(true);
		expect(entry.takes).toBeUndefined();
		expect(entry.orders).toHaveLength(1);
		expect(entry.orders[0]).toMatchObject({
			tokenId: "yes-1",
			side: "BUY",
			limitPrice: 0.16,
			positionBranch: "macro_parity_maker",
		});

		// Matching non-stale resting order is deduplicated.
		const dedup = await runtime.decide({
			nowMs: NOW,
			correlationId: "corr-2",
			ownOrders: [
				{
					orderId: "ord-rest-1",
					tokenId: "yes-1",
					side: "BUY",
					limitPrice: 0.16,
					shares: 25,
					placedAtMs: NOW - 5_000,
				},
			],
			ownFills: [],
		});
		expect(dedup.orders).toHaveLength(0);
		expect(dedup.cancellations).toHaveLength(0);

		// Edge collapse triggers dynamic cancel on frameCancels.
		facts = baseFacts({
			yesBook: {
				bestBid: 0.21,
				bestAsk: 0.23,
				bestBidShares: 40,
				bestAskShares: 40,
			},
			noBook: {
				bestBid: 0.77,
				bestAsk: 0.79,
				bestBidShares: 40,
				bestAskShares: 40,
			},
		});
		const cancelFrame = runtime.frameCancels({
			nowMs: NOW,
			correlationId: "corr-3",
			ownOrders: [
				{
					orderId: "ord-rest-1",
					tokenId: "yes-1",
					side: "BUY",
					limitPrice: 0.205,
					shares: 25,
					placedAtMs: NOW - 5_000,
				},
			],
			ownFills: [],
		});
		expect(cancelFrame).not.toBeNull();
		expect(cancelFrame?.cancellations).toEqual([
			{
				orderId: "ord-rest-1",
				tokenId: "yes-1",
				reason: "cancel_open_orders",
			},
		]);
	});

	it("fails closed on diagnostic_cross when allowDiagnosticCross is false and emits FOK take intent when true", async () => {
		const facts = baseFacts();
		const targetId = macroParityTargetId(COND_ID);
		const crossConfig = {
			...DEFAULT_MACRO_PARITY_CONFIG,
			executionMode: "diagnostic_cross" as const,
		};

		const refused = createMacroParityRuntime({
			assignment: {
				assignmentId: "macro-parity:production",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_ID,
				yesTokenId: "yes-1",
				noTokenId: "no-1",
				config: crossConfig,
			},
			targetId,
			implementationRevision: IMPL_REV,
			allowDiagnosticCross: false,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			slotCapacityUsd: () => 100,
			now: () => NOW,
		});
		await refused.refreshAccount();
		const blocked = await refused.decide({
			nowMs: NOW,
			correlationId: "corr-block",
			ownOrders: [
				{
					orderId: "ord-old",
					tokenId: "yes-1",
					side: "BUY",
					limitPrice: 0.16,
					shares: 25,
					placedAtMs: NOW - 1_000,
				},
			],
			ownFills: [],
		});
		expect(blocked.status).toBe("blocked");
		expect(blocked.reason).toBe("diagnostic_cross_disallowed");
		expect(blocked.orders).toHaveLength(0);
		expect(blocked.takes).toBeUndefined();
		expect(blocked.cancellations).toHaveLength(1);

		const allowed = createMacroParityRuntime({
			assignment: {
				assignmentId: "macro-parity:staging",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_ID,
				yesTokenId: "yes-1",
				noTokenId: "no-1",
				config: crossConfig,
			},
			targetId,
			implementationRevision: IMPL_REV,
			allowDiagnosticCross: true,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			slotCapacityUsd: () => 100,
			now: () => NOW,
		});
		await allowed.refreshAccount();
		const cross = await allowed.decide({
			nowMs: NOW,
			correlationId: "corr-cross",
			ownOrders: [],
			ownFills: [],
		});
		expect(cross.status).toBe("ready");
		expect(cross.reason).toBe("cross_order_placed");
		expect(cross.quoting).toBe(true);
		expect(cross.orders).toHaveLength(0);
		expect(cross.takes).toHaveLength(1);
		const take = cross.takes?.[0];
		if (!take) throw new Error("expected take");
		expect(take).toMatchObject({
			tokenId: "yes-1",
			outcome: "YES",
			limitPrice: 0.18,
			shares: 12,
		});

		// Verify the exact attributes emitted through lightLegTakeIntent (single allowlisted taker site).
		const intent = lightLegTakeIntent({
			marketId: `prediction-market:polymarket:${COND_ID}`,
			conditionId: COND_ID,
			clientOrderId: `0x${"c".repeat(64)}`,
			take,
			lineage: cross.carry().lineage,
			plannerDigest: MACRO_PARITY_PLANNER_DIGEST,
		});
		expect(intent.attributes).toMatchObject({
			placement: "market_fok",
			orderType: "FOK",
			light_leg_take: true,
		});
	});
});

describe("algorithm-control-handler 2-layer diagnostic_cross hard-block", () => {
	function makeFakeTx(args: {
		walletKinds: readonly string[];
		existingControl?: {
			revision: number;
			desired_enabled: number;
			config: unknown;
		};
	}) {
		return {
			execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
				const text = JSON.stringify(query);
				if (text.includes("poly_algorithm_commands")) return [];
				if (text.includes("poly_paper_experiments")) return [];
				if (text.includes("from poly_algorithm_controls")) {
					if (!args.existingControl) return [];
					return [
						{
							environment: "staging",
							revision: args.existingControl.revision,
							desired_enabled: args.existingControl.desired_enabled,
							config: args.existingControl.config,
							risk_start: new Date(NOW).toISOString(),
							stop_status: "STOPPED",
							observed_revision: args.existingControl.revision,
							observation_fresh: true,
							has_wallet_connection: args.walletKinds.length > 0,
						},
					];
				}
				if (text.includes("poly_wallet_connections")) {
					return args.walletKinds.map((kind) => ({ kind }));
				}
				return [{ revision: 1 }];
			}),
		};
	}

	const ctx = {
		accountId: "acct-1",
		principalId: "user-1",
		access: { grantId: "grant-1" },
		scopes: ["poly.account:write"],
	};

	it("hard-blocks macro-parity diagnostic_cross on production and non-paper accounts on configure and enable", async () => {
		const crossPolicy = makePolicy({ executionMode: "diagnostic_cross" });

		// Configure on production -> diagnostic_cross_blocked_on_production
		const prodConfigure = createAlgorithmApplyHandler("production");
		const prodRes = await prodConfigure(
			makeFakeTx({ walletKinds: ["paper"] }) as never,
			{
				billing_account_id: "acct-1",
				algorithm_id: "poly.macro-parity",
				action: "configure",
				expected_revision: 0,
				idempotency_key: "k-prod-cfg",
				config: crossPolicy,
			},
			ctx as never,
		);
		expect(prodRes).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_blocked_on_production",
		});

		// Enable on production -> diagnostic_cross_blocked_on_production
		const prodEnableRes = await prodConfigure(
			makeFakeTx({
				walletKinds: ["paper"],
				existingControl: {
					revision: 1,
					desired_enabled: 0,
					config: crossPolicy,
				},
			}) as never,
			{
				billing_account_id: "acct-1",
				algorithm_id: "poly.macro-parity",
				action: "enable",
				expected_revision: 1,
				idempotency_key: "k-prod-en",
			},
			ctx as never,
		);
		expect(prodEnableRes).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_blocked_on_production",
		});

		// Configure on staging with live connection -> diagnostic_cross_requires_paper_venue
		const stagingHandler = createAlgorithmApplyHandler("staging");
		const liveRes = await stagingHandler(
			makeFakeTx({ walletKinds: ["privy_live"] }) as never,
			{
				billing_account_id: "acct-1",
				algorithm_id: "poly.macro-parity",
				action: "configure",
				expected_revision: 0,
				idempotency_key: "k-live-cfg",
				config: crossPolicy,
			},
			ctx as never,
		);
		expect(liveRes).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_requires_paper_venue",
		});

		// Enable on staging with mixed live+paper -> diagnostic_cross_requires_paper_venue
		const mixedEnableRes = await stagingHandler(
			makeFakeTx({
				walletKinds: ["paper", "privy_live"],
				existingControl: {
					revision: 1,
					desired_enabled: 0,
					config: crossPolicy,
				},
			}) as never,
			{
				billing_account_id: "acct-1",
				algorithm_id: "poly.macro-parity",
				action: "enable",
				expected_revision: 1,
				idempotency_key: "k-mix-en",
			},
			ctx as never,
		);
		expect(mixedEnableRes).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_requires_paper_venue",
		});

		// Unknown selector version refused cleanly.
		const badSelectorRes = await stagingHandler(
			makeFakeTx({ walletKinds: ["paper"] }) as never,
			{
				billing_account_id: "acct-1",
				algorithm_id: "poly.macro-parity",
				action: "configure",
				expected_revision: 0,
				idempotency_key: "k-bad-sel",
				config: makePolicy(
					{},
					{
						kind: "macro_parity_ranked_universe",
						version: "nonexistent/v99",
					},
				),
			},
			ctx as never,
		);
		expect(badSelectorRes).toMatchObject({
			status: "conflict",
			code: "config_invalid",
		});
	});
});

describe("macro-parity lane, control-runtime, and scanner hygiene", () => {
	it("publishes schema-valid macro slate and stops slots on guard halt", async () => {
		const { logger } = createTestLogger();
		const slates: unknown[] = [];
		const stopped = vi.fn(async () => {});
		let haltNow = false;
		const guard = makeGuard({
			readingArrived: () =>
				haltNow
					? {
							kind: "halt",
							reason: "max_assignment_loss",
							reading: {} as never,
						}
					: { kind: "admit" },
		});
		const lane = startMacroParityLane({
			billingAccountId: "acct-1",
			assignmentId: "macro-parity:staging",
			policy: makePolicy(),
			guard,
			logger,
			pollMs: 60_000,
			now: () => NOW,
			onSlate: (s) => slates.push(s),
			getCandidates: async () => ({
				selectorVersion: "macro-parity-ranker/v1",
				scanComplete: true,
				candidates: [
					{
						conditionId: COND_ID,
						rank: 1,
						eventId: "ev-1",
						eventSlug: "january-inflation-us-annual-2027",
						seriesTicker: "KXCPIYOY",
						kalshiEventTicker: "KXCPIYOY-27JAN",
						bracketLabel: "2.6%",
						bracket: { op: "eq", lo10: 26, hi10: 26 },
						yesTokenId: "yes-1",
						noTokenId: "no-1",
						tickSize: 0.01,
						minOrderShares: 5,
						feeDescriptor: { r: 0.01, e: 1, to: true },
						polyCloseUtcMs: CLOSE,
						kalshiCloseUtcMs: CLOSE,
						liquidityUsd: 10_000,
						spreadCents: 2,
						question: "Will US annual inflation be 2.6% in January 2027?",
						umaDisputed: false,
						pendingReview: false,
					},
				],
			}),
			startSlot: async () => ({ stop: stopped }),
		});

		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_ID]);
		expect(PolyAlgorithmSlateSchema.safeParse(slates[0]).success).toBe(true);
		expect(
			(slates[0] as { items: Array<{ marketType: string }> }).items[0]
				?.marketType,
		).toBe("macro");

		haltNow = true;
		await lane.pollNow();
		expect(stopped).toHaveBeenCalledTimes(1);
		expect(lane.activeConditionIds()).toEqual([]);
		await lane.stop();
	});

	it("passes maxSlots > 24 to getCandidates, activates > 24 slots, and caps slate items at 24", async () => {
		const { logger } = createTestLogger();
		const slates: unknown[] = [];
		const seenLimits: number[] = [];
		const policy = MacroParityControlPolicySchema.parse({
			market: { kind: "macro_parity_ranked_universe" },
			config: {},
			maxMarkets: 32,
			risk: {
				nightLossStopUsd: 500,
				lossBudgetUsd: 1_000,
				maxOpenCostUsd: 2_000,
				maxMarketCostUsd: 50,
				maxEventCostUsd: 1_500,
			},
		});
		const candidates = Array.from({ length: 32 }, (_, idx) => ({
			conditionId: `0x${String(idx + 1).padStart(64, "0")}`,
			rank: idx + 1,
			eventId: `ev-${idx % 4}`,
			eventSlug: `macro-event-${idx % 4}`,
			seriesTicker: (idx % 4 === 3
				? "KXPAYROLLS"
				: "KXCPIYOY") as MacroParityMarketFacts["seriesTicker"],
			kalshiEventTicker: idx % 4 === 3 ? "KXPAYROLLS-26DEC" : "KXCPIYOY-27JAN",
			bracketLabel: idx % 4 === 3 ? "0 to 25k" : "2.6%",
			bracket:
				idx % 4 === 3
					? {
							op: "between" as const,
							lo10: 0,
							hi10: 25000,
							unit: "jobs" as const,
						}
					: { op: "eq" as const, lo10: 26, hi10: 26 },
			yesTokenId: `yes-${idx}`,
			noTokenId: `no-${idx}`,
			tickSize: 0.01,
			minOrderShares: 5,
			feeDescriptor: { r: 0.01, e: 1, to: true },
			polyCloseUtcMs: CLOSE,
			kalshiCloseUtcMs: CLOSE,
			liquidityUsd: 10_000 - idx * 100,
			spreadCents: 2,
			question: `Macro market ${idx}`,
			umaDisputed: false,
			pendingReview: false,
		}));
		const lane = startMacroParityLane({
			billingAccountId: "acct-1",
			assignmentId: "macro-parity:staging",
			policy,
			guard: makeGuard(),
			logger,
			pollMs: 60_000,
			now: () => NOW,
			onSlate: (s) => slates.push(s),
			getCandidates: async ({ limit }) => {
				seenLimits.push(limit);
				return {
					selectorVersion: "macro-parity-ranker/v1",
					scanComplete: true,
					candidates: candidates.slice(0, limit),
				};
			},
			startSlot: async () => ({ stop: async () => {} }),
		});

		await lane.pollNow();
		expect(seenLimits[0]).toBe(32);
		expect(lane.activeConditionIds().length).toBeGreaterThan(24);
		expect(lane.activeConditionIds()).toHaveLength(32);
		const parsedSlate = PolyAlgorithmSlateSchema.safeParse(slates[0]);
		expect(parsedSlate.success).toBe(true);
		expect(
			(slates[0] as { items: unknown[] }).items.length,
		).toBeLessThanOrEqual(24);
		await lane.stop();
	});

	it("polls poly.macro-parity strictly on control-runtime using readDb", async () => {
		const queries: string[] = [];
		const readDb = {
			$client: async (strings: TemplateStringsArray, ...values: unknown[]) => {
				queries.push(
					strings.reduce((acc, s, i) => acc + s + String(values[i] ?? ""), ""),
				);
				return [];
			},
		} as unknown as Database;
		const db = {
			execute: vi.fn(async () => []),
		} as unknown as Database;
		const handle = startMacroParityControlRuntime({
			db,
			readDb,
			environment: "staging",
			leaderEpoch: 1,
			buildSha: IMPL_REV,
			current: () => true,
			ledger: {} as OrderLedger,
			recoveryModes: async () => ["paper"],
			inferRealizedFillSource: () => undefined,
			supportsTradeLookup: () => false,
			supportsSimulatorLost: () => true,
			executor: async () => {
				throw new Error("unused");
			},
			bootLane: async () => undefined,
			emit: () => {},
			intervalMs: 60_000,
		});
		await Promise.resolve();
		await Promise.resolve();
		await handle.stop();
		expect(queries[0]).toContain("poly.macro-parity");
	});

	it("enforces strict 7-series classification, anchored YM parsing, jobs-report tag, Gamma array guard, and cached CLOB fd reads", async () => {
		expect(
			classifyPolyMacroSeries({
				eventSlug: "january-inflation-us-annual-2027",
				eventTitle: "US Annual Inflation January 2027",
			}),
		).toBe("KXCPIYOY");
		expect(
			classifyPolyMacroSeries({
				eventSlug: "core-cpi-mom-jan-2027",
				eventTitle: "US Core CPI Monthly January 2027",
			}),
		).toBe("KXCPICORE");
		expect(
			classifyPolyMacroSeries({
				eventSlug: "core-pce-mom-dec-2026",
				eventTitle: "US Core PCE MoM December 2026",
			}),
		).toBe("KXPCECORE");
		expect(
			classifyPolyMacroSeries({
				eventSlug: "core-pce-yoy-december-2026",
				eventTitle: "US Core PCE YoY December 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "core-pce-dec-2026",
				eventTitle: "US Core PCE December 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "december-2026-inflation-argentina-annual",
				eventTitle: "Argentina Annual Inflation December 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "brazil-annual-inflation-2026",
				eventTitle: "Brazil Annual Inflation 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "december-unemployment-rate-mexico",
				eventTitle: "Mexico December Unemployment Rate",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "indian-unemployment-rate-updown-in-december",
				eventTitle: "Indian Unemployment Rate Up/Down in December",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "south-korean-sa-unemployment-updown-in-december",
				eventTitle: "South Korean SA Unemployment Up/Down in December",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "december-2026-inflation-wakanda-annual",
				eventTitle: "Wakanda Annual Inflation December 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "us-unemployment-rate-jan-2027",
				eventTitle: "US Unemployment Rate January 2027",
			}),
		).toBe("KXU3");
		expect(
			classifyPolyMacroSeries({
				eventSlug: "how-many-jobs-added-in-december-20270108",
				eventTitle: "How many jobs added in December?",
			}),
		).toBe("KXPAYROLLS");
		expect(
			classifyPolyMacroSeries({
				eventSlug: "december-unemployment-rate-canada",
				eventTitle: "Canada December Unemployment Rate",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "uk-unemployment-rate-dec-2026",
				eventTitle: "U.K. Unemployment Rate December 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "macro-dec-2026",
				eventTitle: "u.k. cpi",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "u.k.-cpi-december-2026",
				eventTitle: "December CPI",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "jolts-job-openings-november-2026",
				eventTitle: "JOLTS Job Openings November 2026",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "how-many-jobs-added-in-december-20270108",
				eventTitle: "Unemployment vs jobs added",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "us-gdp-q1-2027",
				eventTitle: "US GDP Q1 2027",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "fomc-rate-cut-jan-2027",
				eventTitle: "Fed Decision January 2027",
			}),
		).toBeNull();
		expect(
			classifyPolyMacroSeries({
				eventSlug: "war-inflation-annual-2027",
				eventTitle: "Annual CPI war shock January 2027",
			}),
		).toBeNull();

		expect(
			parsePolyMacroEventYm({
				eventSlug: "january-inflation-us-annual-2027",
				eventTitle: "US Annual Inflation January 2027",
			}),
		).toBe("2027-01");
		expect(
			parsePolyMacroEventYm({
				eventSlug: "jan-or-feb-2027",
				eventTitle: "January 2027 vs February 2027 CPI",
			}),
		).toBeNull();
		// 8-digit release suffix -20270108 never parses as year 2027; endDate fallback resolves 2026-12.
		expect(
			parsePolyMacroEventYm({
				eventSlug: "how-many-jobs-added-in-december-20270108",
				eventTitle: "How many jobs added in December?",
				endDate: "2027-01-09T04:59:00Z",
			}),
		).toBe("2026-12");
		// Explicit 4-digit year always wins over endDate.
		expect(
			parsePolyMacroEventYm({
				eventSlug: "how-many-jobs-added-in-december-2026",
				eventTitle: "How many jobs added in December?",
				endDate: "2028-01-09T04:59:00Z",
			}),
		).toBe("2026-12");
		// Numeric non-year suffix -321 falls back to endDate year.
		expect(
			parsePolyMacroEventYm({
				eventSlug: "how-many-jobs-added-in-january-321",
				eventTitle: "How many jobs added in January?",
				endDate: "2025-02-07T04:59:00Z",
			}),
		).toBe("2025-01");
		// Bare December without year falls back to previous year when endDate is January.
		expect(
			parsePolyMacroEventYm({
				eventSlug: "how-many-jobs-added-in-december",
				eventTitle: "How many jobs added in December?",
				endDate: "2026-01-09T04:59:00Z",
			}),
		).toBe("2025-12");

		// DEFAULT_TAG_SLUGS includes both "economy" and "jobs-report".
		const seenUrls: string[] = [];
		const tagSource = createMacroParityUniverseSource({
			pageSize: 50,
			fetchFn: vi.fn(async (url) => {
				seenUrls.push(String(url));
				return new Response(JSON.stringify([]), { status: 200 });
			}),
		});
		const emptyOk = await tagSource.read();
		expect(emptyOk.scanComplete).toBe(true);
		expect(seenUrls.some((u) => u.includes("tag_slug=economy"))).toBe(true);
		expect(seenUrls.some((u) => u.includes("tag_slug=jobs-report"))).toBe(true);

		// Gamma non-array response fails closed (scanComplete: false).
		const source = createMacroParityUniverseSource({
			pageSize: 100, // clamped to <= 50 internally
			fetchFn: vi.fn(async (url) => {
				expect(String(url)).toContain("limit=50");
				return new Response(JSON.stringify({ events: [] }), { status: 200 });
			}),
		});
		const badEnvelope = await source.read();
		expect(badEnvelope.scanComplete).toBe(false);
		expect(badEnvelope.warnings).toContain("gamma_macro_invalid_envelope");

		// CLOB fee descriptor reader caches valid fd and fails closed on missing fd / HTTP error.
		let calls = 0;
		const feeReader = createCachedClobFeeDescriptorReader({
			fetchFn: vi.fn(async (url) => {
				calls += 1;
				if (String(url).includes("b".repeat(64))) {
					return new Response(
						JSON.stringify({
							c: COND_ID,
							fd: { r: 0.01, e: 1, to: true },
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ c: `0x${"d".repeat(64)}` }), {
					status: 200,
				});
			}),
			now: () => NOW,
		});
		expect(await feeReader.read(COND_ID)).toEqual({ r: 0.01, e: 1, to: true });
		expect(await feeReader.read(COND_ID)).toEqual({ r: 0.01, e: 1, to: true });
		expect(calls).toBe(1);
		expect(await feeReader.read(`0x${"d".repeat(64)}`)).toBeNull();
	});

	it("emits parsedBracket.unit === 'jobs' for KXPAYROLLS through universe source and scanner service", async () => {
		const payrollCond = `0x${"e".repeat(64)}`;
		const source = createMacroParityUniverseSource({
			pageSize: 50,
			now: () => NOW,
			fetchFn: vi.fn(async (url) => {
				if (String(url).includes("tag_slug=jobs-report")) {
					return new Response(
						JSON.stringify([
							{
								id: "ev-nfp",
								slug: "how-many-jobs-added-in-december-20270108",
								title: "How many jobs added in December?",
								endDate: "2027-01-09T04:59:00Z",
								markets: [
									{
										conditionId: payrollCond,
										groupItemTitle: "0 to 25k",
										question: "Will 0 to 25k jobs be added in December?",
										clobTokenIds: JSON.stringify(["yes-nfp", "no-nfp"]),
										orderPriceMinTickSize: 0.01,
										orderMinSize: 5,
										closed: false,
										acceptingOrders: true,
										bestBid: 0.12,
										bestAsk: 0.14,
										liquidityNum: 10_000,
										endDate: "2027-01-09T04:59:00Z",
									},
								],
							},
							{
								id: "ev-ca",
								slug: "december-unemployment-rate-canada",
								title: "Canada December Unemployment Rate",
								markets: [],
							},
							{
								id: "ev-jolts",
								slug: "jolts-job-openings-november-2026",
								title: "JOLTS Job Openings November 2026",
								markets: [],
							},
						]),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify([]), { status: 200 });
			}),
		});
		const kalshiClose = Date.parse("2027-01-08T13:29:00Z");
		const scanner = createMacroParityScannerService({
			source,
			now: () => NOW,
			feeReader: { read: async () => ({ r: 0, e: 1, to: false }) },
			kalshiFeed: {
				subscribe: () => ({
					seriesTicker: null,
					eventTicker: "",
					current: () => null,
					stop: () => {},
				}),
				refreshSeries: async () =>
					new Map([
						[
							"KXPAYROLLS|2026-12",
							{
								seriesTicker: "KXPAYROLLS",
								eventTicker: "KXPAYROLLS-26DEC",
								ym: "2026-12",
								pairKey: "KXPAYROLLS|2026-12",
								kalshiCloseUtcMs: kalshiClose,
								strikes: [
									{ k10: 0, yesBid: 0.78, yesAsk: 0.82 },
									{ k10: 25000, yesBid: 0.58, yesAsk: 0.62 },
								],
								observedAtMs: NOW - 1_000,
								receiptAtMs: NOW - 1_000,
							},
						],
					]),
				getCachedEventsByPairKey: () => new Map(),
				close: () => {},
			},
		});
		const res = await scanner.getCandidates({
			held: [],
			liveSlots: 4,
			limit: 10,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.snapshot.candidates).toHaveLength(1);
		expect(res.snapshot.candidates[0]).toMatchObject({
			seriesTicker: "KXPAYROLLS",
			kalshiEventTicker: "KXPAYROLLS-26DEC",
			parsedBracket: {
				op: "between",
				lo10: 0,
				hi10: 25000,
				unit: "jobs",
				neededK10: [0, 25000],
			},
			item: { ym: "2026-12", pairKey: "KXPAYROLLS|2026-12" },
		});
	});
});
