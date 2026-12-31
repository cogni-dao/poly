// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/rewards-maker`
 * Purpose: Unit tests for `poly.rewards-maker` v0 pure planner, input split,
 *   contract lineage, reason classes, dual-ID control schemas, lane guard
 *   obedience, slate validity, and `startQuoteSession` cross-family isolation.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071339
 * @internal
 */

import type { Database } from "@cogni/db-client";
import {
	PolyAccountAlgorithmsApplyInputSchema,
	PolyAlgorithmSlateSchema,
	PolyRewardsCandidateSchema,
	RewardsMakerControlPolicySchema,
} from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	computeRoutineMetarHigh,
	createMetarWeatherFeed,
	parseRoutineMetarTenthsC,
	parseWeatherMarketSpec,
	roundTenthsToWhole,
} from "@/adapters/server/market-data/metar-weather-feed";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/algorithms";
import {
	DEFAULT_REWARDS_MAKER_CONFIG,
	joinRewardsMakerInput,
	planRewardsMakerQuotes,
	planRewardsMakerWithFeatures,
	REWARDS_MAKER_ALGORITHM_ID,
	REWARDS_MAKER_REASON_CLASSES,
	type RewardsMakerConfig,
	type RewardsMakerInput,
	splitRewardsMakerInput,
} from "@/features/algorithms/rewards-maker";
import {
	createRewardsMakerRuntime,
	REWARDS_MAKER_HEARTBEAT_INTERVAL_MS,
	REWARDS_MAKER_PLANNER_DIGEST,
	type RewardsMakerSlotCandidate,
	startRewardsMakerControlRuntime,
	startRewardsMakerLane,
} from "@/features/algorithms/rewards-maker/runtime";
import type { AssignmentRiskGuard } from "@/features/assignment-guards";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureSnapshot,
} from "@/features/market-features";
import {
	createDecisionBatchWriter,
	type LedgerRow,
	type OrderLedger,
	startQuoteSession,
} from "@/features/trading";
import { asCaller, currentCaller } from "@/shared/observability/pool-caller";

const REVISION = "1111111111111111111111111111111111111111";
const NOW = 1_798_276_000_000;

function baseInput(
	overrides: Partial<RewardsMakerInput> = {},
): RewardsMakerInput {
	return {
		conditionId: "0xabc123",
		yesTokenId: "yes-token",
		noTokenId: "no-token",
		tickSize: 0.01,
		acceptingOrders: true,
		minOrderUsdc: null,
		rewardsMaxSpreadCents: 4.5,
		rewardsMinSizeShares: 10,
		weatherFloor: null,
		yesBook: { bestBid: 0.48, bestAsk: 0.52 },
		noBook: { bestBid: 0.48, bestAsk: 0.52 },
		holdings: [],
		openOrders: [],
		nowMs: NOW,
		endDateMs: NOW + 12 * 3_600_000,
		bookObservedAtMs: NOW - 1_000,
		metadataObservedAtMs: NOW - 2_000,
		accountObservedAtMs: NOW - 3_000,
		weatherObservedAtMs: null,
		...overrides,
	};
}

function baseConfig(
	overrides: Partial<RewardsMakerConfig> = {},
): RewardsMakerConfig {
	return { ...DEFAULT_REWARDS_MAKER_CONFIG, ...overrides };
}

function noopLogger() {
	const log = {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: () => log,
	};
	return log;
}

describe("planRewardsMakerQuotes — pure planner invariants", () => {
	it("places symmetric post-only BUY bids strictly inside rewardsMaxSpread and yesBid + noBid <= 1 - tick", () => {
		const input = baseInput();
		const config = baseConfig({
			quoteOffsetFraction: 0.35,
			maxQuoteOffsetCents: 1.5,
			sizeShares: 25,
			marketCapUsd: 50,
		});
		const plan = planRewardsMakerQuotes({ input, config });
		expect(plan.status).toBe("ready");
		expect(plan.reason).toBe("quote_active");
		expect(plan.orders).toHaveLength(2);
		const yes = plan.orders.find((o) => o.outcome === "YES");
		const no = plan.orders.find((o) => o.outcome === "NO");
		expect(yes).toBeDefined();
		expect(no).toBeDefined();
		expect(yes?.limitPrice).toBeLessThan(input.yesBook?.bestAsk ?? 0);
		expect(no?.limitPrice).toBeLessThan(input.noBook?.bestAsk ?? 0);
		expect(0.5 - (yes?.limitPrice ?? 0)).toBeLessThan(
			input.rewardsMaxSpreadCents / 100,
		);
		expect(0.5 - (no?.limitPrice ?? 0)).toBeLessThan(
			input.rewardsMaxSpreadCents / 100,
		);
		expect((yes?.limitPrice ?? 0) + (no?.limitPrice ?? 0)).toBeLessThanOrEqual(
			1 - input.tickSize + 1e-9,
		);
		expect(yes?.limitPrice).toBe(0.48);
		expect(no?.limitPrice).toBe(0.48);
	});

	it("steps down the tighter-distance leg on yesBid + noBid > 1 - tick tie-break", () => {
		// Force asymmetric rounding around yesMid=0.505, noMid=0.495 with tight spread
		const input = baseInput({
			yesBook: { bestBid: 0.5, bestAsk: 0.51 },
			noBook: { bestBid: 0.49, bestAsk: 0.5 },
			rewardsMaxSpreadCents: 3.0,
		});
		const plan = planRewardsMakerQuotes({
			input,
			config: baseConfig({
				quoteOffsetFraction: 0.05,
				maxQuoteOffsetCents: 0.2,
				marketCapUsd: 50,
				sizeShares: 20,
			}),
		});
		expect(plan.status).toBe("ready");
		const yes = plan.orders.find((o) => o.outcome === "YES");
		const no = plan.orders.find((o) => o.outcome === "NO");
		expect(yes).toBeDefined();
		expect(no).toBeDefined();
		// Before tie-break: yesBid = floor(0.50) = 0.50 (dist 0.005), noBid = floor(0.49) = 0.49 (dist 0.005)
		// Sum = 0.99 === 1 - 0.01 (already strictly <= 1 - tick)
		expect((yes?.limitPrice ?? 0) + (no?.limitPrice ?? 0)).toBeLessThanOrEqual(
			1 - input.tickSize + 1e-9,
		);
		// Test tighter-distance step-down with tick 0.05: yesMid=0.52, noMid=0.48
		const wideTickInput = baseInput({
			tickSize: 0.05,
			yesBook: { bestBid: 0.5, bestAsk: 0.55 },
			noBook: { bestBid: 0.45, bestAsk: 0.5 },
			rewardsMaxSpreadCents: 10,
		});
		const wideTickPlan = planRewardsMakerQuotes({
			input: wideTickInput,
			config: baseConfig({
				quoteOffsetFraction: 0.1,
				maxQuoteOffsetCents: 1.0,
				sizeShares: 10,
				marketCapUsd: 50,
			}),
		});
		expect(wideTickPlan.status).toBe("ready");
		const wy = wideTickPlan.orders.find((o) => o.outcome === "YES");
		const wn = wideTickPlan.orders.find((o) => o.outcome === "NO");
		expect((wy?.limitPrice ?? 0) + (wn?.limitPrice ?? 0)).toBeLessThanOrEqual(
			1 - wideTickInput.tickSize + 1e-9,
		);
		// Both legs stay equidistant instead of pushing the wider leg further out
		const yesDist = 0.525 - (wy?.limitPrice ?? 0);
		const noDist = 0.475 - (wn?.limitPrice ?? 0);
		expect(Math.abs(yesDist - noDist)).toBeLessThanOrEqual(0.05 + 1e-9);
	});

	it("fails closed and cancels all open orders on empty/crossed book, stale facts, boost band exit, near expiry, or not accepting", () => {
		const openOrders = [
			{
				orderId: "ord-2",
				tokenId: "no-token",
				side: "BUY" as const,
				price: 0.48,
				shares: 25,
				placedAtMs: NOW - 10_000,
			},
			{
				orderId: "ord-1",
				tokenId: "yes-token",
				side: "BUY" as const,
				price: 0.48,
				shares: 25,
				placedAtMs: NOW - 10_000,
			},
		];
		const cases: Array<[Partial<RewardsMakerInput>, string, string]> = [
			[{ yesBook: null }, "blocked", "invalid_input"],
			[
				{ yesBook: { bestBid: 0.52, bestAsk: 0.48 } },
				"blocked",
				"invalid_input",
			],
			[{ bookObservedAtMs: NOW - 60_000 }, "blocked", "stale_facts"],
			[{ acceptingOrders: false }, "skipped", "not_accepting_orders"],
			[
				{
					yesBook: { bestBid: 0.04, bestAsk: 0.06 },
					noBook: { bestBid: 0.94, bestAsk: 0.96 },
				},
				"skipped",
				"mid_out_of_boost_band",
			],
			[{ endDateMs: NOW + 30 * 60_000 }, "skipped", "near_expiry"],
		];
		for (const [override, expectedStatus, expectedReason] of cases) {
			const plan = planRewardsMakerQuotes({
				input: baseInput({ openOrders, ...override }),
				config: baseConfig(),
			});
			expect(plan.status).toBe(expectedStatus);
			expect(plan.reason).toBe(expectedReason);
			expect(plan.orders).toHaveLength(0);
			expect(plan.cancellations.map((c) => c.orderId)).toEqual([
				"ord-1",
				"ord-2",
			]);
		}
	});

	it("quotes only the light leg when net inventory hits maxInventorySkewShares", () => {
		const plan = planRewardsMakerQuotes({
			input: baseInput({
				holdings: [{ tokenId: "yes-token", shares: 30, costUsdc: 15 }],
			}),
			config: baseConfig({ maxInventorySkewShares: 25, marketCapUsd: 50 }),
		});
		expect(plan.status).toBe("ready");
		expect(plan.reason).toBe("inventory_skew_single_side");
		expect(plan.orders.map((o) => o.outcome)).toEqual(["NO"]);
	});

	it("respects minOrderUsdc, rewardsMinSizeShares, marketCapUsd, and requoteTicks hold", () => {
		const minNotionalPlan = planRewardsMakerQuotes({
			input: baseInput({
				yesBook: { bestBid: 0.14, bestAsk: 0.16 },
				noBook: { bestBid: 0.84, bestAsk: 0.86 },
				minOrderUsdc: 2,
				rewardsMinSizeShares: 5,
			}),
			config: baseConfig({ sizeShares: 10, marketCapUsd: 50 }),
		});
		expect(minNotionalPlan.status).toBe("ready");
		// YES at ~0.14 needs ceil(2 / 0.14) = 15 shares -> both legs size up to >= 15
		expect(minNotionalPlan.orders[0]?.shares).toBeGreaterThanOrEqual(15);

		const capPlan = planRewardsMakerQuotes({
			input: baseInput({
				holdings: [{ tokenId: "yes-token", shares: 20, costUsdc: 45 }],
			}),
			config: baseConfig({ sizeShares: 25, marketCapUsd: 50 }),
		});
		expect(capPlan.status).toBe("skipped");
		expect(capPlan.reason).toBe("market_cap_reached");

		// Existing orders matching desired price/shares hold without churn
		const first = planRewardsMakerQuotes({
			input: baseInput(),
			config: baseConfig({ requoteTicks: 1 }),
		});
		const hold = planRewardsMakerQuotes({
			input: baseInput({
				openOrders: first.orders.map((o, i) => ({
					orderId: `ord-${i}`,
					tokenId: o.tokenId,
					side: "BUY" as const,
					price: o.limitPrice,
					shares: o.shares,
					placedAtMs: NOW - 5_000,
				})),
			}),
			config: baseConfig({ requoteTicks: 1 }),
		});
		expect(hold.status).toBe("skipped");
		expect(hold.reason).toBe("quote_hold");
		expect(hold.orders).toHaveLength(0);
		expect(hold.cancellations).toHaveLength(0);
	});

	it("is strictly deterministic and round-trips split/join input facts", () => {
		const input = baseInput({
			openOrders: [
				{
					orderId: "ord-1",
					tokenId: "yes-token",
					side: "BUY",
					price: 0.47,
					shares: 25,
					placedAtMs: NOW - 15_000,
				},
			],
		});
		const config = baseConfig();
		expect(planRewardsMakerQuotes({ input, config })).toEqual(
			planRewardsMakerQuotes({ input, config }),
		);
		const { facts, runFacts } = splitRewardsMakerInput(input);
		expect(joinRewardsMakerInput(facts, runFacts)).toEqual(input);
	});
});

describe("poly.rewards-maker contract lineage and control schemas", () => {
	it("evaluates through the registry with valid lineage and exhaustive reason classes", () => {
		const def = ALGORITHM_DEFINITIONS[REWARDS_MAKER_ALGORITHM_ID];
		expect(def.algorithmId).toBe("poly.rewards-maker");
		expect(def.reasonClasses).toEqual(REWARDS_MAKER_REASON_CLASSES);

		const res1 = evaluateAlgorithm({
			definition: def,
			input: baseInput({ nowMs: NOW }),
			config: baseConfig(),
			implementationRevision: REVISION,
			assignmentId: "rewards-maker:candidate-a",
			correlationId: "corr-1",
		});
		const res2 = evaluateAlgorithm({
			definition: def,
			input: baseInput({
				nowMs: NOW + 1_000,
				bookObservedAtMs: NOW,
				metadataObservedAtMs: NOW,
				accountObservedAtMs: NOW,
			}),
			config: baseConfig(),
			implementationRevision: REVISION,
			assignmentId: "rewards-maker:candidate-a",
			correlationId: "corr-2",
		});
		expect(res1.decision.status).toBe("ready");
		expect(res1.lineage.algorithm_id).toBe("poly.rewards-maker");
		expect(res1.lineage.input_snapshot_id).toBe(res2.lineage.input_snapshot_id);
	});

	it("validates dual-ID apply inputs and defaults RewardsMakerControlPolicySchema", () => {
		const parsedPolicy = RewardsMakerControlPolicySchema.safeParse({
			market: {
				kind: "rewards_ranked_universe",
				version: "rewards-ranker/v1",
				scoringSlotCapUsd: 50,
			},
			maxMarkets: 2,
			config: {},
			risk: {
				nightLossStopUsd: 50,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 120,
			},
		});
		expect(parsedPolicy.success).toBe(true);
		if (!parsedPolicy.success) return;
		expect(parsedPolicy.data.config.marketCapUsd).toBe(50);

		expect(
			PolyAccountAlgorithmsApplyInputSchema.safeParse({
				billing_account_id: "acct-1",
				algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
				action: "configure",
				expected_revision: 0,
				idempotency_key: "cfg-1",
				config: parsedPolicy.data,
			}).success,
		).toBe(true);
		expect(
			PolyAccountAlgorithmsApplyInputSchema.safeParse({
				billing_account_id: "acct-1",
				algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
				action: "enable",
				expected_revision: 1,
				idempotency_key: "en-1",
			}).success,
		).toBe(true);
		expect(
			PolyAccountAlgorithmsApplyInputSchema.safeParse({
				billing_account_id: "acct-1",
				algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
				action: "disable",
				expected_revision: 2,
				idempotency_key: "dis-1",
			}).success,
		).toBe(true);
	});
});

describe("cross-family isolation — quote session and lane guard", () => {
	it("threads algorithmId: poly.rewards-maker into ledger methods in startQuoteSession", async () => {
		const findOpenForMakerMarket = vi.fn(async () => []);
		const findPendingFillMarkers = vi.fn(async () => []);
		const isMakerOrderSettled = vi.fn(async () => true);
		const recordMakerCancelAck = vi.fn(async () => {});
		const ledger = {
			forTenant: () => ({
				marketExposure: async () => [],
				insertPending: async () => {},
				recordDecision: async () => {},
			}),
			findOpenForMakerMarket,
			findPendingFillMarkers,
			isMakerOrderSettled,
			insertQuotePending: async () => {},
			markOrderId: async () => {},
			markError: async () => {},
			markCanceled: async () => {},
			updateStatus: async () => {},
			recordMakerCancelAck,
		} as unknown as OrderLedger;
		const decisionWriter = createDecisionBatchWriter({
			flush: async () => {},
			logger: noopLogger(),
		});
		const session = startQuoteSession({
			algorithmId: REWARDS_MAKER_ALGORITHM_ID,
			sessionId: "sess-1",
			tenant: { billing_account_id: "acct-1", created_by_user_id: "user-1" },
			targetId: "rewards-maker:0xabc",
			marketId: "prediction-market:polymarket:0xabc",
			conditionId: "0xabc",
			tokenIds: ["yes-token", "no-token"],
			ledger,
			decisionWriter,
			venue: {
				placeOrder: async () => ({
					order_id: "ord-1",
					client_order_id: "coid-1",
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(NOW).toISOString(),
				}),
				cancelOrder: async () => ({ status: "canceled" }),
				getOrder: async () => ({ status: "not_found" }),
			},
			executionMode: "paper",
			decide: async () => ({
				status: "skipped",
				reason: "quote_hold",
				quoting: true,
				signature: "sig-1",
				correlation_id: "corr-1",
				orders: [],
				cancellations: [],
				record: {},
				carry: () => {
					throw new Error("not_called");
				},
			}),
			now: () => NOW,
			logger: noopLogger(),
		});
		session.wake({ reason: "book_change", observedAtMs: NOW });
		await session.idle();
		await session.stop();
		await decisionWriter.stop();

		expect(findOpenForMakerMarket).toHaveBeenCalledWith(
			expect.objectContaining({ algorithm_id: REWARDS_MAKER_ALGORITHM_ID }),
		);
		expect(findPendingFillMarkers).toHaveBeenCalledWith(
			expect.objectContaining({ algorithm_id: REWARDS_MAKER_ALGORITHM_ID }),
		);
	});

	it("obeys AssignmentRiskGuard halt, caps slot budget, and emits valid PolyAlgorithmSlate", async () => {
		const candidate: RewardsMakerSlotCandidate = {
			conditionId: "0xweather1",
			rank: 1,
			eventSlug: "highest-temp-nyc",
			marketSlug: "46-47f",
			question: "Will NYC high be 46-47F?",
			category: "weather",
			outcomes: ["Yes", "No"],
			tokenIds: ["tok-yes", "tok-no"],
			endDateIso: new Date(NOW + 10 * 3_600_000).toISOString(),
			liquidityUsd: 5000,
			metrics: {
				dailyRateUsd: 25,
				maxSpreadCents: 4.5,
				minSizeShares: 10,
				netExpectedDailyUsd: 8.5,
				spreadCents: 2,
				hoursToExpiry: 10,
			},
		};
		const stopSlot = vi.fn(async () => {});
		const startSlot = vi.fn(async () => ({
			updateCandidate: vi.fn(),
			stop: stopSlot,
		}));
		const slates: unknown[] = [];
		let shouldHalt = false;
		const guard: AssignmentRiskGuard = {
			limits: {
				nightLossStopUsd: 50,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 120,
				startMs: NOW - 1_000,
			},
			pollEveryMs: 60_000,
			refuseBeforeRead: () => null,
			read: async () => ({
				nightStartMs: NOW - 1_000,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 40,
				unmarkedShares: 0,
			}),
			readFailed: () => ({ kind: "refuse" }),
			readingArrived: (_reading) =>
				shouldHalt
					? {
							kind: "halt",
							reason: "night_loss_stop",
							reading: null,
							stopReason: "night_loss_stop",
						}
					: { kind: "admit", stopReason: null },
			recordHalt: () => true,
			invalidate: () => {},
			resetFailures: () => {},
			haltReason: () => (shouldHalt ? "night_loss_stop" : null),
			limitLogFields: () => ({
				night_loss_stop_usd: 50,
				loss_budget_usd: 100,
				max_open_cost_usd: 120,
			}),
			slotCapUsd: (_cfg, _slots) => 35,
		};

		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:candidate-a",
			policy: RewardsMakerControlPolicySchema.parse({
				market: { kind: "rewards_ranked_universe", scoringSlotCapUsd: 50 },
				maxMarkets: 2,
				config: {},
				risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 120 },
			}),
			guard,
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: [candidate],
			}),
			startSlot,
			onSlate: (s) => slates.push(s),
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await lane.pollNow();
		expect(startSlot).toHaveBeenCalledWith(
			expect.objectContaining({
				candidate,
				effectiveMarketCapUsd: 35,
			}),
		);
		expect(PolyAlgorithmSlateSchema.safeParse(slates.at(-1)).success).toBe(
			true,
		);

		shouldHalt = true;
		await lane.pollNow();
		expect(stopSlot).toHaveBeenCalledTimes(1);
		expect(lane.activeConditionIds()).toEqual([]);
		await lane.stop();
	});
});

describe("rewards-maker control runtime recovery and slate persistence (PR #887 review)", () => {
	function makeLedgerRow(overrides: Partial<LedgerRow> = {}): LedgerRow {
		return {
			target_id:
				"rewards-maker:0x0000000000000000000000000000000000000000000000000000000000000001",
			fill_id: "f-1",
			observed_at: new Date(NOW),
			client_order_id: "coid-1",
			order_id: "ord-1",
			status: "open",
			position_lifecycle: null,
			attributes: {
				condition_id:
					"0x0000000000000000000000000000000000000000000000000000000000000001",
			},
			synced_at: null,
			created_at: new Date(NOW - 60_000),
			updated_at: new Date(NOW - 60_000),
			billing_account_id: "acct-1",
			mode: "live",
			...overrides,
		};
	}

	async function flushTick() {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}

	it("skips re-cancel when maker_cancel_ack is recorded and writes final_order_observation on live cancel", async () => {
		const observations: string[] = [];
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("STOPPED")) observations.push("STOPPED");
				if (text.includes("STOPPING")) observations.push("STOPPING");
				if (text.includes("UNCONFIRMED")) observations.push("UNCONFIRMED");
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 0,
					revision: 2,
					enabled_revision: null,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;
		const cancelOrderWithOutcome = vi.fn(async () => ({
			status: "canceled" as const,
		}));
		const updateStatus = vi.fn(async () => {});
		const row = makeLedgerRow({
			attributes: {
				condition_id:
					"0x0000000000000000000000000000000000000000000000000000000000000001",
				maker_cancel_ack: {
					source: "venue_cancel_ack",
					billing_account_id: "acct-1",
					mode: "live",
					order_id: "ord-1",
					observed_at: new Date(NOW - 5_000).toISOString(),
				},
			},
		});
		const ledger = {
			listMakerRecoveryPage: vi.fn(async ({ mode }) =>
				mode === "live" ? [row] : [],
			),
			updateStatus,
			recordMakerCancelAck: vi.fn(async () => {}),
			recordMakerRecovery: vi.fn(async () => {}),
		} as unknown as OrderLedger;
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger,
			resolveVenue: async () => "live",
			executor: async () => ({
				cancelOrderWithOutcome,
				getOrder: async () => ({
					found: {
						order_id: "ord-1",
						client_order_id: "coid-1",
						status: "canceled" as const,
						filled_size_usdc: 0,
						submitted_at: new Date(NOW - 60_000).toISOString(),
						attributes: { sizeMatched: "0" },
					},
				}),
			}),
			bootLane: async () => undefined,
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		await flushTick();
		await handle.stop();

		expect(cancelOrderWithOutcome).not.toHaveBeenCalled();
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "ord-1",
				status: "canceled",
				hot: true,
				final_order_observation: expect.objectContaining({
					source: "venue_get_order",
					status: "canceled",
					fill_evidence: "explicit_zero_size_matched",
				}),
			}),
		);
		expect(observations).toContain("STOPPED");
	});

	it("never blindly cancels not_found orders and settles from verified trade history", async () => {
		const observations: string[] = [];
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("STOPPED")) observations.push("STOPPED");
				if (text.includes("STOPPING")) observations.push("STOPPING");
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 0,
					revision: 2,
					enabled_revision: null,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;
		const updateStatus = vi.fn(async () => {});
		const markCanceled = vi.fn(async () => {});
		const recordMakerRecovery = vi.fn(async () => {});
		const row = makeLedgerRow();
		const ledger = {
			listMakerRecoveryPage: vi.fn(async ({ mode }) =>
				mode === "live" ? [row] : [],
			),
			updateStatus,
			markCanceled,
			recordMakerCancelAck: vi.fn(async () => {}),
			recordMakerRecovery,
		} as unknown as OrderLedger;
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger,
			resolveVenue: async () => "live",
			readOpenOrders: async () => [],
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({
					status: "not_found" as const,
				}),
				getOrder: async () => ({ status: "not_found" as const }),
				getOrderFillsFromTrades: async () => ({
					orderId: "ord-1",
					filledShares: 10,
					filledUsdc: 4.8,
					fillPrice: 0.48,
					executionRole: "maker" as const,
				}),
			}),
			bootLane: async () => undefined,
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		await flushTick();
		await handle.stop();

		expect(markCanceled).not.toHaveBeenCalled();
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "ord-1",
				status: "filled",
				total_shares: 10,
				filled_size_usdc: 4.8,
				realized_fill_source: "clob_associated_trades",
				venue_fill_role: "maker",
				hot: true,
			}),
		);
		expect(observations).toContain("STOPPED");
	});

	it("flushes initial slate after observation insert when early UPDATE returns 0 rows", async () => {
		let observationExists = false;
		let slateWrites = 0;
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("insert into poly_algorithm_observations")) {
					observationExists = true;
					return [];
				}
				if (text.includes("with target as")) {
					if (!observationExists)
						return [{ row_exists: false, updated: false }];
					slateWrites += 1;
					return [{ row_exists: true, updated: true }];
				}
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 1,
					revision: 1,
					enabled_revision: 1,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;
		const slate = PolyAlgorithmSlateSchema.parse({
			changedAt: new Date(NOW).toISOString(),
			counts: { candidates: 1, eligible: 1, prepared: 0, active: 1 },
			items: [],
		});
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: {} as OrderLedger,
			resolveVenue: async () => "live",
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" }),
				getOrder: async () => ({ status: "not_found" }),
			}),
			bootLane: async (_control, helpers) => {
				// Simulate pollNow firing before writeObservation inserts the row
				helpers.reportSlate(slate);
				await Promise.resolve();
				return { stop: async () => {} };
			},
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => {
			expect(slateWrites).toBe(1);
		});
		await handle.stop();

		expect(slateWrites).toBe(1);
	});

	it("never writes clob_order_trades_zero for partial/matched canceled receipts or transient getOrder errors", async () => {
		const observations: string[] = [];
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("STOPPED")) observations.push("STOPPED");
				if (text.includes("STOPPING")) observations.push("STOPPING");
				if (text.includes("UNCONFIRMED")) observations.push("UNCONFIRMED");
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 0,
					revision: 2,
					enabled_revision: null,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;
		const updateStatus = vi.fn(async () => {});
		const getOrderFillsFromTrades = vi.fn(async () => ({
			orderId: "ord-1",
			filledShares: 0,
			filledUsdc: 0,
			fillPrice: null,
		}));
		const row = makeLedgerRow({
			attributes: {
				condition_id:
					"0x0000000000000000000000000000000000000000000000000000000000000001",
				maker_cancel_ack: {
					source: "venue_cancel_ack",
					billing_account_id: "acct-1",
					mode: "live",
					order_id: "ord-1",
					observed_at: new Date(NOW - 5_000).toISOString(),
				},
			},
		});
		const ledger = {
			listMakerRecoveryPage: vi.fn(async ({ mode }) =>
				mode === "live" ? [row] : [],
			),
			updateStatus,
			recordMakerCancelAck: vi.fn(async () => {}),
			recordMakerRecovery: vi.fn(async () => {}),
		} as unknown as OrderLedger;
		const handle1 = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger,
			resolveVenue: async () => "live",
			readOpenOrders: async () => [],
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" as const }),
				getOrder: async () => ({
					found: {
						order_id: "ord-1",
						client_order_id: "coid-1",
						status: "canceled" as const,
						filled_size_usdc: 4.8,
						submitted_at: new Date(NOW - 60_000).toISOString(),
						attributes: { sizeMatched: "10" },
					},
				}),
				getOrderFillsFromTrades,
			}),
			bootLane: async () => undefined,
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		await flushTick();
		await handle1.stop();

		expect(updateStatus).not.toHaveBeenCalled();
		expect(observations).toContain("STOPPING");
		expect(observations).not.toContain("STOPPED");

		getOrderFillsFromTrades.mockClear();
		const handle2 = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger,
			resolveVenue: async () => "live",
			readOpenOrders: async () => [],
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" as const }),
				getOrder: async () => {
					throw new Error("http_status=503");
				},
				getOrderFillsFromTrades,
			}),
			bootLane: async () => undefined,
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		await flushTick();
		await handle2.stop();

		expect(getOrderFillsFromTrades).not.toHaveBeenCalled();
		expect(updateStatus).not.toHaveBeenCalled();
	});

	it("caches slate digest when observation row already holds matching digest", async () => {
		let executeCalls = 0;
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("with target as")) {
					executeCalls += 1;
					return [{ row_exists: true, updated: false }];
				}
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 1,
					revision: 1,
					enabled_revision: 1,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;
		const slate = PolyAlgorithmSlateSchema.parse({
			changedAt: new Date(NOW).toISOString(),
			counts: { candidates: 1, eligible: 1, prepared: 0, active: 1 },
			items: [],
		});
		let report: ((s: typeof slate) => void) | undefined;
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: {} as OrderLedger,
			resolveVenue: async () => "live",
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" }),
				getOrder: async () => ({ status: "not_found" }),
			}),
			bootLane: async (_control, helpers) => {
				report = helpers.reportSlate;
				helpers.reportSlate(slate);
				return { stop: async () => {} };
			},
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => {
			expect(executeCalls).toBe(1);
		});
		report?.(slate);
		await flushTick();
		await handle.stop();

		expect(executeCalls).toBe(1);
	});

	it("strips changedAt from slateDigest so unchanged polls emit zero writes (bug.5382)", async () => {
		let executeCalls = 0;
		const writtenSlates: string[] = [];
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("with target as")) {
					executeCalls += 1;
					writtenSlates.push(text);
					return [{ row_exists: true, updated: true }];
				}
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "preview",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 1,
					revision: 1,
					enabled_revision: 1,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;
		const baseSlate = {
			counts: { candidates: 1, eligible: 1, prepared: 0, active: 1 },
			items: [],
		};
		let report:
			| ((s: ReturnType<typeof PolyAlgorithmSlateSchema.parse>) => void)
			| undefined;
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "preview",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: {} as OrderLedger,
			resolveVenue: async () => "paper",
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" }),
				getOrder: async () => ({ status: "not_found" }),
			}),
			bootLane: async (_control, helpers) => {
				report = helpers.reportSlate;
				return { stop: async () => {} };
			},
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => NOW,
		});
		try {
			await vi.waitFor(() => {
				expect(report).toBeDefined();
			});
			report?.(
				PolyAlgorithmSlateSchema.parse({
					...baseSlate,
					changedAt: new Date(NOW).toISOString(),
				}),
			);
			await vi.waitFor(() => {
				expect(executeCalls).toBe(1);
			});

			// Identical slate content with a later changedAt must emit 0 additional writes.
			report?.(
				PolyAlgorithmSlateSchema.parse({
					...baseSlate,
					changedAt: new Date(NOW + 60_000).toISOString(),
				}),
			);
			await flushTick();
			expect(executeCalls).toBe(1);

			// Real content change writes once with the updated changedAt.
			const changedIso = new Date(NOW + 120_000).toISOString();
			report?.(
				PolyAlgorithmSlateSchema.parse({
					counts: { candidates: 2, eligible: 1, prepared: 0, active: 1 },
					items: [],
					changedAt: changedIso,
				}),
			);
			await vi.waitFor(() => {
				expect(executeCalls).toBe(2);
			});
			expect(writtenSlates.at(-1)).toContain(changedIso);
		} finally {
			await handle.stop();
		}
	});
});

describe("rewards-maker handover and rotation orphan sweep (bug.5354)", () => {
	const COND_A =
		"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const COND_B =
		"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
	const COND_C =
		"0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

	function makeCandidate(conditionId: string): RewardsMakerSlotCandidate {
		return {
			conditionId,
			rank: 1,
			eventSlug: "highest-temp-nyc",
			marketSlug: "46-47f",
			question: "Will NYC high be 46-47F?",
			category: "weather",
			outcomes: ["Yes", "No"],
			tokenIds: ["tok-yes", "tok-no"],
			endDateIso: new Date(NOW + 10 * 3_600_000).toISOString(),
			liquidityUsd: 5000,
			metrics: {
				dailyRateUsd: 25,
				maxSpreadCents: 4.5,
				minSizeShares: 10,
				netExpectedDailyUsd: 8.5,
				spreadCents: 2,
				hoursToExpiry: 10,
			},
		};
	}

	function makeGuard(
		getVerdict: () => "admit" | "refuse" | "halt",
	): AssignmentRiskGuard {
		return {
			limits: {
				nightLossStopUsd: 50,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 120,
				startMs: NOW - 1_000,
			},
			pollEveryMs: 60_000,
			refuseBeforeRead: () => null,
			read: async () => ({
				nightStartMs: NOW - 1_000,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			}),
			readFailed: () => ({ kind: "refuse" }),
			readingArrived: () => {
				const v = getVerdict();
				if (v === "halt") {
					return {
						kind: "halt",
						reason: "night_loss_stop",
						reading: null,
						stopReason: "night_loss_stop",
					};
				}
				if (v === "refuse") return { kind: "refuse" };
				return { kind: "admit", stopReason: null };
			},
			recordHalt: () => true,
			invalidate: () => {},
			resetFailures: () => {},
			haltReason: () => (getVerdict() === "halt" ? "night_loss_stop" : null),
			limitLogFields: () => ({
				night_loss_stop_usd: 50,
				loss_budget_usd: 100,
				max_open_cost_usd: 120,
			}),
			slotCapUsd: () => 25,
		};
	}

	function makeLedgerRow(overrides: Partial<LedgerRow> = {}): LedgerRow {
		return {
			target_id: `rewards-maker:${COND_B}`,
			fill_id: "f-b",
			observed_at: new Date(NOW),
			client_order_id: "coid-b",
			order_id: "ord-b",
			status: "open",
			position_lifecycle: null,
			attributes: { condition_id: COND_B },
			synced_at: null,
			created_at: new Date(NOW - 60_000),
			updated_at: new Date(NOW - 60_000),
			billing_account_id: "acct-1",
			mode: "live",
			...overrides,
		};
	}

	it("keeps hasInitialPollCompleted false on error, null, refuse, and stop; flips true only on halt or admit+snapshot", async () => {
		let verdict: "admit" | "refuse" | "halt" = "refuse";
		let mode: "throw" | "null" | "ok" = "throw";
		const policy = RewardsMakerControlPolicySchema.parse({
			market: { kind: "rewards_ranked_universe", scoringSlotCapUsd: 25 },
			maxMarkets: 2,
			config: {},
			risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 120 },
		});
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy,
			guard: makeGuard(() => verdict),
			getCandidates: async () => {
				if (mode === "throw") throw new Error("gamma_down");
				if (mode === "null") return null;
				return {
					selectorVersion: "rewards-ranker/v1",
					candidates: [makeCandidate(COND_A)],
				};
			},
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		expect(lane.hasInitialPollCompleted()).toBe(false);

		// refuse verdict + valid snapshot must stay false
		mode = "ok";
		await lane.pollNow();
		expect(lane.hasInitialPollCompleted()).toBe(false);

		// admit + throw / null must stay false
		verdict = "admit";
		mode = "throw";
		await lane.pollNow();
		expect(lane.hasInitialPollCompleted()).toBe(false);
		mode = "null";
		await lane.pollNow();
		expect(lane.hasInitialPollCompleted()).toBe(false);

		// admit + valid snapshot flips true
		mode = "ok";
		await lane.pollNow();
		expect(lane.hasInitialPollCompleted()).toBe(true);
		await lane.stop();

		// halt verdict flips true after stopAllSlots when still current
		verdict = "halt";
		const haltedLane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy,
			guard: makeGuard(() => verdict),
			getCandidates: async () => {
				throw new Error("should_not_call");
			},
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await haltedLane.pollNow();
		expect(haltedLane.hasInitialPollCompleted()).toBe(true);
		await haltedLane.stop();

		// stopping mid-startSlot must NOT flip true on break fallthrough
		verdict = "admit";
		let resolveSlot: (() => void) | undefined;
		const slotStarted = new Promise<void>((resolve) => {
			resolveSlot = resolve;
		});
		const stoppedLane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy,
			guard: makeGuard(() => verdict),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: [makeCandidate(COND_A)],
			}),
			startSlot: async () => {
				resolveSlot?.();
				await new Promise((r) => setTimeout(r, 15));
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await slotStarted;
		await stoppedLane.stop("handover");
		expect(stoppedLane.hasInitialPollCompleted()).toBe(false);
	});

	it("sweeps rotated-off, null-cid, and opposite-mode orphans with rewards_orphan_swept while sparing active brackets", async () => {
		const emitted: Record<string, unknown>[] = [];
		const db = { execute: vi.fn(async () => []) } as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 1,
					revision: 3,
					enabled_revision: 3,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(NOW),
				},
			],
		} as unknown as Database;

		const liveRows: LedgerRow[] = [
			// Active bracket (uppercase hex) with null order_id -> skipped before unresolvedCount
			makeLedgerRow({
				client_order_id: "coid-active-pending",
				order_id: null,
				attributes: { condition_id: `0x${COND_A.slice(2).toUpperCase()}` },
			}),
			// Active bracket (uppercase hex) with open order -> preserved
			makeLedgerRow({
				client_order_id: "coid-a",
				order_id: "ord-a",
				attributes: { condition_id: `0x${COND_A.slice(2).toUpperCase()}` },
			}),
			// Rotated-off bracket -> canceled with receipt + rewards_orphan_swept
			makeLedgerRow({
				client_order_id: "coid-b",
				order_id: "ord-b",
				attributes: { condition_id: COND_B },
			}),
			// Unparseable conditionId -> swept
			makeLedgerRow({
				client_order_id: "coid-null-cid",
				order_id: "ord-null-cid",
				attributes: {},
			}),
		];
		const paperRows: LedgerRow[] = [
			// Opposite-mode stale order -> resolved from trade history with rewards_orphan_swept
			makeLedgerRow({
				client_order_id: "coid-paper",
				order_id: "ord-paper",
				mode: "paper",
				attributes: { condition_id: COND_C },
			}),
		];
		const listMakerRecoveryPage = vi.fn(async ({ mode }) =>
			mode === "live" ? liveRows : paperRows,
		);
		const updateStatus = vi.fn(async () => {});
		const cancelOrderWithOutcome = vi.fn(async () => ({
			status: "canceled" as const,
		}));
		const executorFactory = vi.fn(async () => ({
			cancelOrderWithOutcome,
			getOrder: async (orderId: string) => ({
				found: {
					order_id: orderId,
					client_order_id: `c-${orderId}`,
					status: "canceled" as const,
					filled_size_usdc: 0,
					submitted_at: new Date(NOW - 60_000).toISOString(),
					attributes: { sizeMatched: "0" },
				},
			}),
		}));
		const ledger = {
			listMakerRecoveryPage,
			updateStatus,
			recordMakerCancelAck: vi.fn(async () => {}),
			recordMakerRecovery: vi.fn(async () => {}),
		} as unknown as OrderLedger;

		let ready = false;
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger,
			resolveVenue: async () => "live",
			executor: executorFactory,
			bootLane: async () => ({
				activeConditionIds: () => [COND_A],
				hasInitialPollCompleted: () => ready,
				stop: async () => {},
			}),
			emit: (fields) => emitted.push(fields),
			intervalMs: 25,
			orphanSweepIntervalMs: 60_000,
			now: () => NOW,
		});

		// Pre-poll gate: no sweep while hasInitialPollCompleted() === false
		await new Promise((r) => setTimeout(r, 40));
		expect(listMakerRecoveryPage).not.toHaveBeenCalled();

		// Flip ready: next tick triggers orphan sweep across both live and paper modes
		ready = true;
		await vi.waitFor(() => {
			expect(emitted.some((f) => f.phase === "orphan_sweep")).toBe(true);
		});
		await handle.stop();

		expect(listMakerRecoveryPage).toHaveBeenCalledWith(
			expect.objectContaining({
				mode: "live",
				algorithmId: REWARDS_MAKER_ALGORITHM_ID,
			}),
		);
		expect(listMakerRecoveryPage).toHaveBeenCalledWith(
			expect.objectContaining({
				mode: "paper",
				algorithmId: REWARDS_MAKER_ALGORITHM_ID,
			}),
		);
		expect(cancelOrderWithOutcome).toHaveBeenCalledWith("ord-b");
		expect(cancelOrderWithOutcome).toHaveBeenCalledWith("ord-null-cid");
		expect(cancelOrderWithOutcome).toHaveBeenCalledWith("ord-paper");
		expect(cancelOrderWithOutcome).not.toHaveBeenCalledWith("ord-a");
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "ord-b",
				status: "canceled",
				reason: "rewards_orphan_swept",
			}),
		);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "ord-paper",
				status: "canceled",
				reason: "rewards_orphan_swept",
			}),
		);
		expect(emitted).toContainEqual(
			expect.objectContaining({
				phase: "orphan_sweep",
				swept_count: 3,
				unresolved_count: 0,
				active_conditions_count: 1,
				has_more_pages: false,
			}),
		);
	});

	it("skips executor instantiation when 0 orphans exist, throttles, resets on revision bump, and aborts mid-sweep on handover", async () => {
		let nowMs = NOW;
		let revision = 1;
		const emitted: Record<string, unknown>[] = [];
		const db = { execute: vi.fn(async () => []) } as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "production",
					algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
					desired_enabled: 1,
					revision,
					enabled_revision: revision,
					config: {},
					risk_start: new Date(NOW - 10_000),
					updated_at: new Date(nowMs),
				},
			],
		} as unknown as Database;

		const listMakerRecoveryPage = vi.fn(async ({ mode }) =>
			mode === "live"
				? [
						makeLedgerRow({
							client_order_id: "coid-a",
							order_id: "ord-a",
							attributes: { condition_id: COND_A },
						}),
					]
				: [],
		);
		const executorFactory = vi.fn(async () => ({
			cancelOrderWithOutcome: async () => ({ status: "canceled" as const }),
			getOrder: async () => ({ status: "not_found" as const }),
		}));
		const handle = startRewardsMakerControlRuntime({
			db,
			readDb,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: {
				listMakerRecoveryPage,
				updateStatus: vi.fn(async () => {}),
				recordMakerCancelAck: vi.fn(async () => {}),
				recordMakerRecovery: vi.fn(async () => {}),
			} as unknown as OrderLedger,
			resolveVenue: async () => "live",
			executor: executorFactory,
			bootLane: async () => ({
				activeConditionIds: () => [COND_A],
				hasInitialPollCompleted: () => true,
				stop: async () => {},
			}),
			emit: (fields) => emitted.push(fields),
			intervalMs: 20,
			orphanSweepIntervalMs: 60_000,
			now: () => nowMs,
		});

		await vi.waitFor(() => {
			expect(emitted.filter((f) => f.phase === "orphan_sweep")).toHaveLength(1);
		});
		expect(executorFactory).not.toHaveBeenCalled();

		// Within throttle window: no second sweep
		await new Promise((r) => setTimeout(r, 45));
		expect(listMakerRecoveryPage).toHaveBeenCalledTimes(2); // live + paper once

		// Revision bump clears throttle and re-sweeps immediately even before intervalMs
		revision = 2;
		nowMs += 1_000;
		await vi.waitFor(() => {
			expect(emitted.filter((f) => f.phase === "orphan_sweep")).toHaveLength(2);
		});
		await handle.stop("handover");

		// Mid-sweep stillCurrent() abort: cancel only first row if handle stops during cancel
		const canceledIds: string[] = [];
		const abortEmitted: Record<string, unknown>[] = [];
		let abortHandle: ReturnType<typeof startRewardsMakerControlRuntime>;
		abortHandle = startRewardsMakerControlRuntime({
			db,
			readDb: {
				$client: async () => [
					{
						billing_account_id: "acct-1",
						environment: "production",
						algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
						desired_enabled: 1,
						revision: 5,
						enabled_revision: 5,
						config: {},
						risk_start: new Date(NOW - 10_000),
						updated_at: new Date(NOW),
					},
				],
			} as unknown as Database,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: {
				listMakerRecoveryPage: vi.fn(async ({ mode }) =>
					mode === "live"
						? [
								makeLedgerRow({
									client_order_id: "coid-1",
									order_id: "ord-1",
									attributes: { condition_id: COND_B },
								}),
								makeLedgerRow({
									client_order_id: "coid-2",
									order_id: "ord-2",
									attributes: { condition_id: COND_C },
								}),
							]
						: [],
				),
				updateStatus: vi.fn(async () => {}),
				recordMakerCancelAck: vi.fn(async () => {}),
				recordMakerRecovery: vi.fn(async () => {}),
			} as unknown as OrderLedger,
			resolveVenue: async () => "live",
			executor: async () => ({
				cancelOrderWithOutcome: async (orderId: string) => {
					canceledIds.push(orderId);
					await abortHandle.stop("handover");
					return { status: "canceled" as const };
				},
				getOrder: async (orderId: string) => ({
					found: {
						order_id: orderId,
						client_order_id: `c-${orderId}`,
						status: "canceled" as const,
						filled_size_usdc: 0,
						submitted_at: new Date(NOW - 60_000).toISOString(),
						attributes: { sizeMatched: "0" },
					},
				}),
			}),
			bootLane: async () => ({
				activeConditionIds: () => [COND_A],
				hasInitialPollCompleted: () => true,
				stop: async () => {},
			}),
			emit: (fields) => abortEmitted.push(fields),
			intervalMs: 600_000,
			orphanSweepIntervalMs: 60_000,
			now: () => NOW,
		});

		await vi.waitFor(() => {
			expect(canceledIds).toEqual(["ord-1"]);
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(canceledIds).toEqual(["ord-1"]);
		expect(abortEmitted.some((f) => f.phase === "orphan_sweep")).toBe(false);
	});

	it("widens heartbeat to 10s, batches steady-state enabled heartbeats, skips confirmed STOPPED rows, evicts deleted rows, and preserves asCaller (bug.5378)", async () => {
		expect(REWARDS_MAKER_HEARTBEAT_INTERVAL_MS).toBe(10_000);
		expect(REWARDS_MAKER_HEARTBEAT_INTERVAL_MS * 3).toBe(30_000);

		const makeRow = (
			billingAccountId: string,
			desiredEnabled: number,
			revision: number,
		) => ({
			billing_account_id: billingAccountId,
			environment: "production",
			algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
			desired_enabled: desiredEnabled,
			revision,
			enabled_revision: desiredEnabled === 1 ? revision : null,
			config: {},
			risk_start: new Date(NOW - 10_000),
			updated_at: new Date(NOW),
		});
		const offRow = makeRow("acct-off", 0, 1);
		let rows = [makeRow("acct-a", 1, 2), makeRow("acct-b", 1, 4), offRow];
		const sqlWrites: string[] = [];
		const callers: string[] = [];
		let failNextWrite = false;
		const listMakerRecoveryPage = vi.fn(async () => []);
		const handle = asCaller(
			"rewards-maker-control-runtime",
			startRewardsMakerControlRuntime,
		)({
			db: {
				execute: vi.fn(async (q: unknown) => {
					callers.push(currentCaller());
					if (failNextWrite) {
						failNextWrite = false;
						throw new Error("transient_db_error");
					}
					sqlWrites.push(JSON.stringify(q));
					return [];
				}),
			} as unknown as Database,
			readDb: {
				$client: async () => rows,
			} as unknown as Database,
			environment: "production",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: { listMakerRecoveryPage } as unknown as OrderLedger,
			resolveVenue: async () => "paper",
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" as const }),
				getOrder: async () => ({ status: "not_found" as const }),
			}),
			bootLane: async () => ({ stop: async () => {} }),
			emit: vi.fn(),
			intervalMs: 25,
			orphanSweepIntervalMs: 60_000,
			now: () => NOW,
		});

		try {
			await vi.waitFor(() => {
				expect(sqlWrites.length).toBeGreaterThanOrEqual(3);
			});
			expect(listMakerRecoveryPage).toHaveBeenCalledTimes(2); // live + paper once
			expect(callers.every((c) => c === "rewards-maker-control-runtime")).toBe(
				true,
			);

			await vi.waitFor(() => {
				const batched = sqlWrites.filter((s) =>
					s.includes("jsonb_to_recordset"),
				);
				expect(batched.length).toBeGreaterThanOrEqual(2);
				const latest = batched.at(-1) ?? "";
				expect(latest).toContain("acct-a");
				expect(latest).toContain("acct-b");
				expect(latest).toContain(REWARDS_MAKER_PLANNER_DIGEST);
				expect(latest).not.toContain("acct-off");
			});
			expect(listMakerRecoveryPage).toHaveBeenCalledTimes(2);

			// Deleting acct-off evicts lastObserved (Note 1); re-inserting re-confirms STOPPED.
			rows = rows.slice(0, 2);
			await new Promise((r) => setTimeout(r, 70));
			rows = [...rows, offRow];
			await vi.waitFor(() => {
				expect(listMakerRecoveryPage).toHaveBeenCalledTimes(4);
			});

			// Bumping revision re-verifies STOPPED; transient write failure retries on next tick.
			failNextWrite = true;
			rows = [
				rows[0] as typeof offRow,
				rows[1] as typeof offRow,
				{ ...offRow, revision: 2 },
			];
			await vi.waitFor(() => {
				expect(listMakerRecoveryPage.mock.calls.length).toBeGreaterThanOrEqual(
					8,
				);
			});
		} finally {
			await handle.stop("handover");
		}
	});
});

describe("Wave 2 — live METAR T_max floor cancel shield (rewards-maker/v1, task.1791071354)", () => {
	it("rounds all 9 Polymarket contract examples and negative boundaries with exact integer math", () => {
		const cCases: Array<[number, number]> = [
			[139, 14],
			[174, 17],
			[165, 17],
			[-17, -2],
			[-85, -8],
			[-175, -17],
			[-5, 0],
			[0, 0],
			[5, 1],
		];
		for (const [tenths, expected] of cCases) {
			expect(roundTenthsToWhole(tenths, "C")).toBe(expected);
		}
		const fCases: Array<[number, number]> = [
			[183, 65],
			[178, 64],
			[190, 66],
			[-225, -8],
			[-226, -9],
			[0, 32],
		];
		for (const [tenths, expected] of fCases) {
			expect(roundTenthsToWhole(tenths, "F")).toBe(expected);
		}
	});

	it("excludes SPECI, prefers post-RMK T-group, falls back to body group, and normalizes M00", () => {
		expect(
			parseRoutineMetarTenthsC({
				metarType: "SPECI",
				rawOb: "METAR KMIA 261853Z 24/15 RMK T03000150",
			}),
		).toBeNull();
		expect(
			parseRoutineMetarTenthsC({
				metarType: "METAR",
				rawOb: "SPECI KMIA 261853Z 24/15 RMK T03000150",
			}),
		).toBeNull();
		expect(
			parseRoutineMetarTenthsC({
				metarType: "METAR",
				rawOb: "METAR KMIA 261853Z 05012KT 24/15 A3023 RMK AO2 T02390150",
			}),
		).toBe(239);
		expect(
			parseRoutineMetarTenthsC({
				metarType: "METAR",
				rawOb: "METAR RJTT 261830Z 33006KT 01/M08 Q1012 NOSIG",
			}),
		).toBe(10);
		expect(
			parseRoutineMetarTenthsC({
				metarType: "METAR",
				rawOb: "METAR KORD 261830Z 33006KT M00/M05 Q1012",
			}),
		).toBe(0);
		// Pre-RMK fake T-group must be ignored
		expect(
			parseRoutineMetarTenthsC({
				metarType: "METAR",
				rawOb: "METAR RJTT 261830Z T03500100 01/M08 Q1012 RMK AO2",
			}),
		).toBe(10);
	});

	it("enforces the unambiguous adjacent >5.0C glitch filter across all spike positions", () => {
		const dayStart = Date.parse("2026-12-27T05:00:00Z");
		const dayEnd = Date.parse("2026-12-28T05:00:00Z");
		const mk = (minOffset: number, tenthsC: number) => ({
			obsTime: Math.floor((dayStart + minOffset * 60_000) / 1_000),
			metarType: "METAR",
			rawOb: `METAR KMIA 270000Z 00/00 RMK T${tenthsC < 0 ? "1" : "0"}${String(Math.abs(tenthsC)).padStart(3, "0")}0000`,
		});

		// Single report held
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 50)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBeNull();
		// obs[0] corrupted spike rejected
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 350), mk(120, 20), mk(180, 20)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(2);
		// Morning spike NOT retroactively confirmed by afternoon peak
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 100), mk(120, 250), mk(180, 120), mk(240, 200)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(12);
		// Trailing spike held
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 20), mk(120, 20), mk(180, 350)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(2);
		// Real fast rise confirmed adjacently
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 20), mk(120, 80), mk(180, 120)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(12);
		// Outside day window dropped
		expect(
			computeRoutineMetarHigh({
				records: [mk(-60, 400), mk(-30, 400), mk(60, 50), mk(120, 50)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(5);
	});

	it("parses Polymarket resolutionSource ICAO/day windows, ranges, negatives, and skips top-tail brackets", () => {
		const vilk = parseWeatherMarketSpec({
			resolutionSource:
				"https://aviationweather.gov/api/data/metar?ids=VILK&format=raw&date=2026-12-27T21:30:00Z&hours=30",
			groupItemTitle: "22°C",
		});
		expect(vilk).toEqual({
			icao: "VILK",
			dayStartUtcMs: Date.parse("2026-12-26T18:30:00Z"),
			dayEndUtcMs: Date.parse("2026-12-27T18:30:00Z"),
			unit: "C",
			bracketMaxInclusive: 22,
		});
		expect(
			parseWeatherMarketSpec({
				resolutionSource:
					"https://aviationweather.gov/api/data/metar?ids=KMIA&format=raw&date=2026-12-28T08:00:00Z&hours=30",
				groupItemTitle: "80°F to 81°F",
			})?.bracketMaxInclusive,
		).toBe(81);
		expect(
			parseWeatherMarketSpec({
				resolutionSource:
					"https://aviationweather.gov/api/data/metar?ids=KLGA&format=raw&date=2026-12-27T08:00:00Z&hours=30",
				question: "Will NYC be between −5 and −4°F?",
			}),
		).toMatchObject({ unit: "F", bracketMaxInclusive: -4 });
		expect(
			parseWeatherMarketSpec({
				resolutionSource:
					"https://aviationweather.gov/api/data/metar?ids=RJTT&format=raw&date=2026-12-27T18:00:00Z&hours=30",
				groupItemTitle: "11°C or higher",
			}),
		).toBeNull();
		expect(
			parseWeatherMarketSpec({
				resolutionSource:
					"https://example.com/api/data/metar?ids=RJTT&date=2026-12-27T18:00:00Z",
				groupItemTitle: "8°C",
			}),
		).toBeNull();
	});

	it("isolates monotonic cache by (icao, dayStart, dayEnd, unit) and logs metar_poll_failed on outage", async () => {
		const logger = noopLogger();
		const updates: number[] = [];
		let failNext = false;
		const feed = createMetarWeatherFeed({
			logger,
			pollMs: 600_000,
			now: () => NOW,
			fetchFn: async () => {
				if (failNext) return new Response("err", { status: 503 });
				return new Response(
					JSON.stringify([
						{
							icaoId: "RJTT",
							obsTime: Math.floor(Date.parse("2026-12-26T06:00:00Z") / 1_000),
							metarType: "METAR",
							rawOb: "METAR RJTT 260600Z 15/10 RMK T01500100",
						},
						{
							icaoId: "RJTT",
							obsTime: Math.floor(Date.parse("2026-12-26T07:00:00Z") / 1_000),
							metarType: "METAR",
							rawOb: "METAR RJTT 260700Z 15/10 RMK T01500100",
						},
					]),
					{ status: 200 },
				);
			},
		});
		const day1 = feed.register(
			{
				icao: "RJTT",
				dayStartUtcMs: Date.parse("2026-12-25T15:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-26T15:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 12,
			},
			(ts) => updates.push(ts),
		);
		const day2 = feed.register(
			{
				icao: "RJTT",
				dayStartUtcMs: Date.parse("2026-12-26T15:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-27T15:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 8,
			},
			(ts) => updates.push(ts),
		);
		await vi.waitFor(() => {
			expect(day1.current()?.observedHigh).toBe(15);
		});
		expect(day2.current()).toBeNull();
		expect(updates).toHaveLength(1);
		day1.stop();
		day2.stop();

		failNext = true;
		const subFail = feed.register(
			{
				icao: "KMIA",
				dayStartUtcMs: Date.parse("2026-12-26T05:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-27T05:00:00Z"),
				unit: "F",
				bracketMaxInclusive: 80,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(logger.warn).toHaveBeenCalledWith(
				expect.objectContaining({ phase: "metar_poll_failed" }),
				expect.any(String),
			);
		});
		expect(subFail.current()).toBeNull();
		feed.close();
	});

	it("cancels open orders on weather_floor_eliminated even with stale book, quotes on equality, and round-trips input-v2 + contract schema", () => {
		const openOrders = [
			{
				orderId: "ord-1",
				tokenId: "yes-token",
				side: "BUY" as const,
				price: 0.48,
				shares: 20,
				placedAtMs: NOW - 5_000,
			},
		];
		const eliminated = planRewardsMakerQuotes({
			input: baseInput({
				openOrders,
				bookObservedAtMs: NOW - 120_000, // stale book must not block cancel
				weatherFloor: {
					unit: "C",
					bracketMaxInclusive: 13,
					observedHigh: 14,
				},
				weatherObservedAtMs: NOW - 1_000,
			}),
			config: baseConfig(),
		});
		expect(eliminated.status).toBe("skipped");
		expect(eliminated.reason).toBe("weather_floor_eliminated");
		expect(eliminated.orders).toHaveLength(0);
		expect(eliminated.cancellations.map((c) => c.orderId)).toEqual(["ord-1"]);

		const equalHigh = planRewardsMakerQuotes({
			input: baseInput({
				weatherFloor: {
					unit: "C",
					bracketMaxInclusive: 13,
					observedHigh: 13,
				},
				weatherObservedAtMs: NOW - 1_000,
			}),
			config: baseConfig(),
		});
		expect(equalHigh.status).toBe("ready");

		const inp = baseInput({
			weatherFloor: { unit: "F", bracketMaxInclusive: 81, observedHigh: 80 },
			weatherObservedAtMs: NOW - 2_000,
		});
		const { facts, runFacts } = splitRewardsMakerInput(inp);
		expect(joinRewardsMakerInput(facts, runFacts)).toEqual(inp);

		const def = ALGORITHM_DEFINITIONS[REWARDS_MAKER_ALGORITHM_ID];
		expect(def.codeVersion).toBe("rewards-maker/v2");
		expect(def.inputContractVersion).toBe("rewards-maker-input-v2");

		expect(
			PolyRewardsCandidateSchema.safeParse({
				conditionId: "0xabc",
				rank: 1,
				eventSlug: "highest-temp-tokyo",
				marketSlug: "8c",
				question: "Will Tokyo be 8C?",
				category: "weather_daily",
				polymarketUrl: "https://polymarket.com/event/highest-temp-tokyo",
				outcomes: ["Yes", "No"],
				tokenIds: ["1", "2"],
				mid: 0.5,
				bestBid: 0.48,
				bestAsk: 0.52,
				feesEnabled: false,
				endDateIso: "2026-12-27T12:00:00.000Z",
				resolutionSource:
					"https://aviationweather.gov/api/data/metar?ids=RJTT&format=raw&date=2026-12-27T18:00:00Z&hours=30",
				groupItemTitle: "8°C",
				volume24hUsd: 1000,
				liquidityUsd: 2000,
				metrics: {
					dailyRateUsd: 20,
					maxSpreadCents: 4.5,
					minSizeShares: 20,
					poolScoreProxy: 10,
					quoteOffsetCents: 1.5,
					modeledSharesPerSide: 20,
					grossDailyRewardUsd: 5,
					max1mJumpCents: 2,
					jumps3cPerDay: 0,
					jumpAdverseCostUsd: 0.5,
					netExpectedDailyUsd: 4.5,
					spreadCents: 4,
					hoursToExpiry: 12,
				},
			}).success,
		).toBe(true);
	});

	it("coalesces simultaneous register() calls into one batched GET and rejects non-https resolutionSource", async () => {
		expect(
			parseWeatherMarketSpec({
				resolutionSource:
					"http://aviationweather.gov/api/data/metar?ids=RJTT&format=raw&date=2026-12-27T18:00:00Z&hours=30",
				groupItemTitle: "8°C",
			}),
		).toBeNull();

		const urls: string[] = [];
		const feed = createMetarWeatherFeed({
			logger: noopLogger(),
			pollMs: 600_000,
			registerCoalesceMs: 20,
			now: () => NOW,
			fetchFn: async (input) => {
				urls.push(String(input));
				return new Response(JSON.stringify([]), { status: 200 });
			},
		});
		const sub1 = feed.register(
			{
				icao: "ZGGG",
				dayStartUtcMs: Date.parse("2026-12-26T16:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-27T16:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		const sub2 = feed.register(
			{
				icao: "EDDM",
				dayStartUtcMs: Date.parse("2026-12-26T23:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-27T23:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 6,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(urls).toHaveLength(1);
		});
		expect(urls[0]).toContain("ids=EDDM%2CZGGG");
		await new Promise((r) => setTimeout(r, 40));
		expect(urls).toHaveLength(1);
		sub1.stop();
		sub2.stop();
		feed.close();
	});

	it("schedules a follow-up batched poll when a new ICAO registers during an in-flight poll", async () => {
		const urls: string[] = [];
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const feed = createMetarWeatherFeed({
			logger: noopLogger(),
			pollMs: 600_000,
			registerCoalesceMs: 0,
			now: () => NOW,
			fetchFn: async (input) => {
				urls.push(String(input));
				if (urls.length === 1) await firstGate;
				return new Response(JSON.stringify([]), { status: 200 });
			},
		});
		const sub1 = feed.register(
			{
				icao: "ZGGG",
				dayStartUtcMs: Date.parse("2026-12-26T16:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-27T16:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(urls).toHaveLength(1);
		});
		const sub2 = feed.register(
			{
				icao: "EDDM",
				dayStartUtcMs: Date.parse("2026-12-26T23:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-27T23:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 6,
			},
			() => {},
		);
		releaseFirst();
		await vi.waitFor(() => {
			expect(urls).toHaveLength(2);
		});
		expect(urls[0]).toContain("ids=ZGGG");
		expect(urls[1]).toContain("ids=EDDM%2CZGGG");
		sub1.stop();
		sub2.stop();
		feed.close();
	});

	it("emits metar_poll_ok on first poll and on floor increase, not on unchanged repeat polls", async () => {
		const logger = noopLogger();
		let highTenths = "0150";
		const feed = createMetarWeatherFeed({
			logger,
			pollMs: 25,
			registerCoalesceMs: 0,
			now: () => NOW,
			fetchFn: async () =>
				new Response(
					JSON.stringify([
						{
							icaoId: "RJTT",
							obsTime: Math.floor(Date.parse("2026-12-26T06:00:00Z") / 1_000),
							metarType: "METAR",
							rawOb: `METAR RJTT 260600Z 15/10 RMK T${highTenths}0100`,
						},
						{
							icaoId: "RJTT",
							obsTime: Math.floor(Date.parse("2026-12-26T07:00:00Z") / 1_000),
							metarType: "METAR",
							rawOb: `METAR RJTT 260700Z 15/10 RMK T${highTenths}0100`,
						},
					]),
					{ status: 200 },
				),
		});
		const sub = feed.register(
			{
				icao: "RJTT",
				dayStartUtcMs: Date.parse("2026-12-25T15:00:00Z"),
				dayEndUtcMs: Date.parse("2026-12-26T15:00:00Z"),
				unit: "C",
				bracketMaxInclusive: 12,
			},
			() => {},
		);
		const pollOkCalls = () =>
			(logger.info as ReturnType<typeof vi.fn>).mock.calls.filter(
				([fields]) =>
					(fields as { phase?: string } | undefined)?.phase === "metar_poll_ok",
			);
		await vi.waitFor(() => {
			expect(pollOkCalls()).toHaveLength(1);
		});
		// Wait through unchanged repeat polls
		await new Promise((r) => setTimeout(r, 70));
		expect(pollOkCalls()).toHaveLength(1);
		// Floor increase triggers a second metar_poll_ok
		highTenths = "0170";
		await vi.waitFor(() => {
			expect(pollOkCalls()).toHaveLength(2);
		});
		sub.stop();
		feed.close();
	});

	it("deduplicates duplicate obsTime records so repeated spikes cannot self-confirm", () => {
		const dayStart = Date.parse("2026-12-27T05:00:00Z");
		const dayEnd = Date.parse("2026-12-28T05:00:00Z");
		const mk = (minOffset: number, tenthsC: number) => ({
			obsTime: Math.floor((dayStart + minOffset * 60_000) / 1_000),
			metarType: "METAR",
			rawOb: `METAR KMIA 270000Z 00/00 RMK T${tenthsC < 0 ? "1" : "0"}${String(Math.abs(tenthsC)).padStart(3, "0")}0000`,
		});
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 20), mk(120, 20), mk(180, 350), mk(180, 350)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(2);
		expect(
			computeRoutineMetarHigh({
				records: [mk(60, 20), mk(120, 20), mk(180, 350), mk(180, 25)],
				dayStartUtcMs: dayStart,
				dayEndUtcMs: dayEnd,
				unit: "C",
			}),
		).toBe(3);
	});
});

describe("Wave 3 — lane hysteresis, mid alignment, and refusal eviction (§10 Rev 2, task.1791071355)", () => {
	const COND_A =
		"0x1111111111111111111111111111111111111111111111111111111111111111";
	const COND_B =
		"0x2222222222222222222222222222222222222222222222222222222222222222";
	const COND_C =
		"0x3333333333333333333333333333333333333333333333333333333333333333";

	function makeCandidate(
		conditionId: string,
		overrides: Partial<RewardsMakerSlotCandidate> & {
			metrics?: Partial<RewardsMakerSlotCandidate["metrics"]>;
		} = {},
	): RewardsMakerSlotCandidate {
		const { metrics, ...rest } = overrides;
		return {
			conditionId,
			rank: 1,
			eventSlug: `event-${conditionId.slice(-4)}`,
			marketSlug: "bracket",
			question: "Will high be X?",
			category: "weather_daily",
			outcomes: ["Yes", "No"],
			tokenIds: [`yes-${conditionId.slice(-4)}`, `no-${conditionId.slice(-4)}`],
			endDateIso: new Date(NOW + 12 * 3_600_000).toISOString(),
			mid: 0.5,
			liquidityUsd: 1000,
			metrics: {
				dailyRateUsd: 20,
				maxSpreadCents: 4.5,
				minSizeShares: 20,
				netExpectedDailyUsd: 4,
				spreadCents: 3,
				hoursToExpiry: 12,
				...metrics,
			},
			...rest,
		};
	}

	function makeAdmitGuard(slotCap = 25): AssignmentRiskGuard {
		return {
			limits: {
				nightLossStopUsd: 50,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 160,
				startMs: NOW - 1_000,
			},
			pollEveryMs: 60_000,
			refuseBeforeRead: () => null,
			read: async () => ({
				nightStartMs: NOW - 1_000,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			}),
			readFailed: () => ({ kind: "refuse" }),
			readingArrived: () => ({ kind: "admit", stopReason: null }),
			recordHalt: () => true,
			invalidate: () => {},
			resetFailures: () => {},
			haltReason: () => null,
			limitLogFields: () => ({
				night_loss_stop_usd: 50,
				loss_budget_usd: 100,
				max_open_cost_usd: 160,
			}),
			slotCapUsd: () => slotCap,
		};
	}

	function makeUniversePolicy(maxMarkets = 2) {
		return RewardsMakerControlPolicySchema.parse({
			market: { kind: "rewards_ranked_universe", scoringSlotCapUsd: 25 },
			maxMarkets,
			config: { minMid: 0.27, maxMid: 0.73, minHoursToExpiry: 1.5 },
			risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 160 },
		});
	}

	it("aligns mid band and rejects empty/whitespace eventSlug in rewards_ranked_universe mode while preserving condition mode", async () => {
		let cands: RewardsMakerSlotCandidate[] = [
			makeCandidate(COND_A, { mid: 0.2 }),
			makeCandidate(COND_B, { mid: Number.NaN }),
			makeCandidate(COND_C, { eventSlug: "   " }),
		];
		const started: string[] = [];
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makeUniversePolicy(2),
			guard: makeAdmitGuard(),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: cands,
			}),
			startSlot: async ({ candidate }) => {
				started.push(candidate.conditionId);
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		expect(started).toEqual([]);

		// Omitted mid passes legacy callers
		cands = [makeCandidate(COND_A, { mid: undefined })];
		await lane.pollNow();
		expect(started).toEqual([COND_A]);
		await lane.stop();

		// Condition mode still admits out-of-band mid
		const condStarted: string[] = [];
		const condLane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:cond",
			policy: RewardsMakerControlPolicySchema.parse({
				market: { kind: "condition", conditionId: COND_A },
				maxMarkets: 1,
				config: { minMid: 0.27, maxMid: 0.73, minHoursToExpiry: 1.5 },
				risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 160 },
			}),
			guard: makeAdmitGuard(),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: [makeCandidate(COND_A, { mid: 0.15, eventSlug: "  " })],
			}),
			startSlot: async ({ candidate }) => {
				condStarted.push(candidate.conditionId);
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() =>
			expect(condLane.hasInitialPollCompleted()).toBe(true),
		);
		expect(condStarted).toEqual([COND_A]);
		await condLane.stop();
	});

	it("retains soft-missed slots for 4 polls, evicts on 5th, resets on recovery, and handles [neg, miss x4, neg]", async () => {
		let cands: RewardsMakerSlotCandidate[] = [makeCandidate(COND_A)];
		const stopped: string[] = [];
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makeUniversePolicy(1),
			guard: makeAdmitGuard(),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: cands,
			}),
			startSlot: async ({ candidate }) => ({
				updateCandidate: () => {},
				stop: async () => {
					stopped.push(candidate.conditionId);
				},
			}),
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_A]));

		// 4 misses retain
		cands = [];
		for (let i = 0; i < 4; i++) await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_A]);
		expect(stopped).toHaveLength(0);

		// Recovery resets missedPolls
		cands = [makeCandidate(COND_A)];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_A]);

		// 5 consecutive misses evict on the 5th
		cands = [];
		for (let i = 0; i < 4; i++) await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_A]);
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);
		expect(stopped).toEqual([COND_A]);

		// [neg, miss x4, neg] evicts on poll 6 without starving either counter
		cands = [makeCandidate(COND_B)];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_B]);
		cands = [makeCandidate(COND_B, { metrics: { netExpectedDailyUsd: -0.5 } })];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_B]);
		cands = [];
		for (let i = 0; i < 4; i++) await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_B]);
		cands = [makeCandidate(COND_B, { metrics: { netExpectedDailyUsd: -0.5 } })];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);
		await lane.stop();
	});

	it("hard-exits immediately on nearExpiry, ineligible_metrics (incl. NaN/empty slug), mid_out_of_band, and prevents sibling eventSlug stacking during grace", async () => {
		let cands: RewardsMakerSlotCandidate[] = [
			makeCandidate(COND_A, { eventSlug: "NYC-TEMP" }),
		];
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makeUniversePolicy(2),
			guard: makeAdmitGuard(),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: cands,
			}),
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_A]));

		// While COND_A is in grace miss, sibling bracket COND_B with same eventSlug must NOT stack
		cands = [makeCandidate(COND_B, { eventSlug: " nyc-temp " })];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_A]);

		// NaN netExpectedDailyUsd hard-exits COND_A immediately (0 grace polls)
		cands = [
			makeCandidate(COND_A, {
				eventSlug: "NYC-TEMP",
				metrics: { netExpectedDailyUsd: Number.NaN },
			}),
		];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);

		// Re-admit COND_A, hard-exit via mid drift
		cands = [makeCandidate(COND_A)];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_A]);
		cands = [makeCandidate(COND_A, { mid: 0.8 })];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);

		// Re-admit COND_B, hard-exit via freshRaw.metrics.hoursToExpiry
		cands = [makeCandidate(COND_B)];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_B]);
		cands = [makeCandidate(COND_B, { metrics: { hoursToExpiry: 0.5 } })];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);

		// Re-admit COND_C, hard-exit via empty eventSlug
		cands = [makeCandidate(COND_C)];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_C]);
		cands = [makeCandidate(COND_C, { eventSlug: "   " })];
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);
		await lane.stop();
	});

	it("handles reportSlotReason: ignores market_cap_reached, permanently blocks weather_floor_eliminated, cools down not_accepting_orders, fences stale/pre-resolve callbacks, and drains pendingRepoll after inFlight=null", async () => {
		let nowMs = NOW;
		const reporters = new Map<string, ((r: string) => void) | undefined>();
		let releaseSecondPoll!: () => void;
		let pauseNextPoll = false;
		let pollCount = 0;

		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makeUniversePolicy(1),
			guard: makeAdmitGuard(12),
			getCandidates: async () => {
				pollCount += 1;
				if (pauseNextPoll) {
					pauseNextPoll = false;
					await new Promise<void>((resolve) => {
						releaseSecondPoll = resolve;
					});
				}
				return {
					selectorVersion: "rewards-ranker/v1",
					candidates: [
						makeCandidate(COND_A, { metrics: { minSizeShares: 10 } }),
						makeCandidate(COND_B, { metrics: { minSizeShares: 10 } }),
					],
				};
			},
			startSlot: async ({ candidate, reportSlotReason }) => {
				// Fire pre-resolve callback — must be ignored!
				if (candidate.conditionId === COND_A) {
					reportSlotReason?.("weather_floor_eliminated");
				}
				reporters.set(candidate.conditionId, reportSlotReason);
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger: noopLogger(),
			pollMs: 600_000,
			marketCooldownMs: 60_000,
			minRepollIntervalMs: 0,
			now: () => nowMs,
		});
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_A]));

		// market_cap_reached must be ignored (no churn spiral under low slotCapUsd)
		const pollsBeforeCap = pollCount;
		reporters.get(COND_A)?.("market_cap_reached");
		await new Promise((r) => setTimeout(r, 20));
		expect(pollCount).toBe(pollsBeforeCap);
		expect(lane.activeConditionIds()).toEqual([COND_A]);

		// Mid-inFlight weather_floor_eliminated queues pendingRepoll and drains strictly after inFlight=null
		pauseNextPoll = true;
		const inFlightPoll = lane.pollNow();
		await vi.waitFor(() => expect(releaseSecondPoll).toBeTypeOf("function"));
		reporters.get(COND_A)?.("weather_floor_eliminated");
		releaseSecondPoll();
		await inFlightPoll;
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_B]));

		// COND_B hits not_accepting_orders -> cooled down (neither A nor B eligible)
		reporters.get(COND_B)?.("not_accepting_orders");
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([]));

		// Stale COND_A callback after replacement does nothing
		const pollsBeforeStale = pollCount;
		reporters.get(COND_A)?.("not_accepting_orders");
		await new Promise((r) => setTimeout(r, 20));
		expect(pollCount).toBe(pollsBeforeStale);

		// Before cooldown expires, COND_B stays out
		nowMs += 30_000;
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([]);

		// After cooldown expires, COND_B re-admits while COND_A stays permanently eliminated
		nowMs += 35_000;
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_B]);

		// Stop suppresses pendingRepoll timers
		await lane.stop();
		const pollsAfterStop = pollCount;
		reporters.get(COND_B)?.("weather_floor_eliminated");
		await new Promise((r) => setTimeout(r, 20));
		expect(pollCount).toBe(pollsAfterStop);
	});

	it("invokes runtime onDecisionReason in decide() only (not frameCancels) and isolates callback errors", async () => {
		const reasons: string[] = [];
		const rt = createRewardsMakerRuntime({
			assignment: {
				assignmentId: "rewards-maker:test",
				billingAccountId: "acct-1",
				createdByUserId: "usr-1",
				conditionId: COND_A,
				yesTokenId: "yes-tok",
				noTokenId: "no-tok",
				config: baseConfig(),
			},
			targetId: `rewards-maker:${COND_A}`,
			implementationRevision: REVISION,
			facts: {
				current: () => ({
					conditionId: COND_A,
					yesTokenId: "yes-tok",
					noTokenId: "no-tok",
					tickSize: 0.01,
					acceptingOrders: true,
					minOrderUsdc: 1,
					rewardsMaxSpreadCents: 4.5,
					rewardsMinSizeShares: 20,
					weatherFloor: {
						unit: "C",
						bracketMaxInclusive: 10,
						observedHigh: 12,
					},
					yesBook: { bestBid: 0.48, bestAsk: 0.52 },
					noBook: { bestBid: 0.48, bestAsk: 0.52 },
					endDateMs: NOW + 12 * 3_600_000,
					bookObservedAtMs: NOW - 1_000,
					metadataObservedAtMs: NOW - 1_000,
					weatherObservedAtMs: NOW - 1_000,
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			onDecisionReason: (r) => {
				reasons.push(r);
				throw new Error("observer_boom");
			},
			now: () => NOW,
		});
		await rt.refreshAccount();

		// frameCancels must NOT invoke onDecisionReason
		const fc = rt.frameCancels({
			nowMs: NOW,
			ownOrders: [
				{
					orderId: "ord-1",
					tokenId: "yes-tok",
					outcome: "YES",
					limitPrice: 0.48,
					shares: 20,
					placedAtMs: NOW - 5_000,
				},
			],
		});
		expect(fc?.reason).toBe("weather_floor_eliminated");
		expect(reasons).toEqual([]);

		// decide() invokes onDecisionReason and survives thrown errors
		const d = await rt.decide({
			correlationId: "corr-1",
			nowMs: NOW,
			ownOrders: [],
			ownFills: [],
		});
		expect(d.reason).toBe("weather_floor_eliminated");
		expect(reasons).toEqual(["weather_floor_eliminated"]);
	});
});

describe("rewards-maker lane dynamic effective slot headroom (§11, task.1791071356)", () => {
	const COND_A =
		"0x0000000000000000000000000000000000000000000000000000000000000101";
	const COND_B =
		"0x0000000000000000000000000000000000000000000000000000000000000102";
	const COND_C =
		"0x0000000000000000000000000000000000000000000000000000000000000103";

	function makeCandidate(
		conditionId: string,
		eventSlug: string,
		rank: number,
		minSizeShares = 20,
	): RewardsMakerSlotCandidate {
		return {
			conditionId,
			rank,
			eventSlug,
			marketSlug: eventSlug,
			question: `Will ${eventSlug}?`,
			category: "weather_daily",
			outcomes: ["Yes", "No"],
			tokenIds: [`yes-${rank}`, `no-${rank}`],
			endDateIso: new Date(NOW + 12 * 3_600_000).toISOString(),
			mid: 0.5,
			liquidityUsd: 1_000,
			metrics: {
				dailyRateUsd: 20,
				maxSpreadCents: 4.5,
				minSizeShares,
				netExpectedDailyUsd: 5 - rank * 0.1,
				spreadCents: 2,
				hoursToExpiry: 12,
			},
		};
	}

	function makeGuard(getRemainingUsd: () => number): AssignmentRiskGuard {
		return {
			refuseBeforeRead: () => null,
			read: async () => ({
				nightStartMs: NOW - 3_600_000,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			}),
			readingArrived: (reading) => ({ kind: "admit", reading }),
			readFailed: () => ({ kind: "refuse", reason: "read_failed" }),
			recordHalt: () => {},
			haltReason: () => null,
			slotCapUsd: (configuredMarketCapUsd, targetLiveSlots) =>
				Math.min(
					configuredMarketCapUsd,
					Math.max(0, getRemainingUsd()) /
						Math.max(1, Math.floor(targetLiveSlots)),
				),
		};
	}

	function makePolicy(args: {
		maxMarkets: number;
		marketCapUsd?: number;
		sizeShares?: number;
		kind?: "rewards_ranked_universe" | "condition";
	}) {
		const marketCapUsd = args.marketCapUsd ?? 25;
		const sizeShares = args.sizeShares ?? 20;
		return RewardsMakerControlPolicySchema.parse({
			market:
				args.kind === "condition"
					? { kind: "condition", conditionId: COND_A }
					: {
							kind: "rewards_ranked_universe",
							version: "rewards-ranker/v1",
							scoringSlotCapUsd: marketCapUsd,
						},
			config: baseConfig({ marketCapUsd, sizeShares }),
			maxMarkets: args.maxMarkets,
			risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 160 },
		});
	}

	function lastSlateLog(logger: ReturnType<typeof noopLogger>) {
		const calls = logger.info.mock.calls as Array<
			[Record<string, unknown>, string]
		>;
		return calls.at(-1)?.[0];
	}

	it("steps maxMarkets 3 -> 2 -> 1 under tight headroom and lifts slotCapUsd to viable budget", async () => {
		const candidates = [
			makeCandidate(COND_A, "city-a", 1),
			makeCandidate(COND_B, "city-b", 2),
			makeCandidate(COND_C, "city-c", 3),
		];
		const logger = noopLogger();
		const started: Array<{ id: string; cap: number }> = [];
		// remaining = 25.41 -> 3 slots = $8.47 (<$20), 2 slots = $12.705 (<$20), 1 slot = $25.00
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 3, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => 25.41),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async ({ candidate, effectiveMarketCapUsd }) => {
				started.push({ id: candidate.conditionId, cap: effectiveMarketCapUsd });
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(started.length).toBe(1));
		expect(started).toEqual([{ id: COND_A, cap: 25 }]);
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 1,
			configured_max_markets: 3,
			slot_cap_usd: 25,
			active_slots: 1,
		});
		await lane.stop();
	});

	it("keeps current targetSlots at exact boundary effectiveMarketCapUsd === minViableSlotUsd", async () => {
		const candidates = [
			makeCandidate(COND_A, "city-a", 1),
			makeCandidate(COND_B, "city-b", 2),
			makeCandidate(COND_C, "city-c", 3),
		];
		const logger = noopLogger();
		const started: Array<{ id: string; cap: number }> = [];
		// remaining = 60, maxMarkets = 3 -> 60 / 3 = 20 === min(25, 20)
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 3, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => 60),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async ({ candidate, effectiveMarketCapUsd }) => {
				started.push({ id: candidate.conditionId, cap: effectiveMarketCapUsd });
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(started.length).toBe(3));
		expect(started.map((s) => s.cap)).toEqual([20, 20, 20]);
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 3,
			configured_max_markets: 3,
			slot_cap_usd: 20,
			active_slots: 3,
		});
		await lane.stop();
	});

	it("uses full maxMarkets with ample headroom and pins condition mode to targetSlots=1", async () => {
		const candidates = [
			makeCandidate(COND_A, "city-a", 1),
			makeCandidate(COND_B, "city-b", 2),
		];
		const loggerAmple = noopLogger();
		const laneAmple = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 2, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => 200),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger: loggerAmple,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() =>
			expect(laneAmple.activeConditionIds()).toHaveLength(2),
		);
		expect(lastSlateLog(loggerAmple)).toMatchObject({
			target_slots: 2,
			configured_max_markets: 2,
			slot_cap_usd: 25,
		});
		await laneAmple.stop();

		const loggerCond = noopLogger();
		const laneCond = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({
				maxMarkets: 3,
				marketCapUsd: 25,
				sizeShares: 20,
				kind: "condition",
			}),
			guard: makeGuard(() => 200),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger: loggerCond,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() =>
			expect(laneCond.activeConditionIds()).toEqual([COND_A]),
		);
		expect(lastSlateLog(loggerCond)).toMatchObject({
			target_slots: 1,
			configured_max_markets: 3,
			slot_cap_usd: 25,
		});
		await laneCond.stop();
	});

	it("preserves active slots on headroom shrink, blocks extra admissions, and scales back up when headroom recovers", async () => {
		const candidates = [
			makeCandidate(COND_A, "city-a", 1),
			makeCandidate(COND_B, "city-b", 2),
		];
		let remainingUsd = 25.41;
		const stopSlot = vi.fn(async () => {});
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 2, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => remainingUsd),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: stopSlot,
			}),
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_A]));
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 1,
			configured_max_markets: 2,
			slot_cap_usd: 25,
		});

		// Headroom drops to $5 -> active slot A is NOT evicted mid-hedge, slot B is NOT admitted
		remainingUsd = 5;
		await lane.pollNow();
		expect(stopSlot).not.toHaveBeenCalled();
		expect(lane.activeConditionIds()).toEqual([COND_A]);
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 1,
			configured_max_markets: 2,
			slot_cap_usd: 5,
			active_slots: 1,
		});

		// Headroom recovers to $80 -> automatically scales back up to targetSlots=2 and admits slot B
		remainingUsd = 80;
		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_A, COND_B]);
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 2,
			configured_max_markets: 2,
			slot_cap_usd: 25,
			active_slots: 2,
		});
		await lane.stop();
	});

	it("admits 0 slots when remaining headroom is 0", async () => {
		const logger = noopLogger();
		const startSlot = vi.fn(async () => ({
			updateCandidate: () => {},
			stop: async () => {},
		}));
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 3, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => 0),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: [makeCandidate(COND_A, "city-a", 1)],
			}),
			startSlot,
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		expect(startSlot).not.toHaveBeenCalled();
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 1,
			configured_max_markets: 3,
			slot_cap_usd: 0,
			active_slots: 0,
		});
		await lane.stop();
	});

	it("clamps minViableSlotUsd to marketCapUsd when marketCapUsd < sizeShares", async () => {
		const candidates = [
			makeCandidate(COND_A, "city-a", 1, 10),
			makeCandidate(COND_B, "city-b", 2, 10),
		];
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 2, marketCapUsd: 10, sizeShares: 25 }),
			guard: makeGuard(() => 20),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.activeConditionIds()).toHaveLength(2));
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 2,
			configured_max_markets: 2,
			slot_cap_usd: 10,
		});
		await lane.stop();
	});
});

describe("rewards-maker per-market cap-exhausted rotation & NB-1 guard (§12 Rev 2, task.1791071357)", () => {
	const COND_A =
		"0x0000000000000000000000000000000000000000000000000000000000000201";
	const COND_B =
		"0x0000000000000000000000000000000000000000000000000000000000000202";
	const COND_C =
		"0x0000000000000000000000000000000000000000000000000000000000000203";

	function makeCandidate(
		conditionId: string,
		eventSlug: string,
		rank: number,
		minSizeShares = 20,
	): RewardsMakerSlotCandidate {
		return {
			conditionId,
			rank,
			eventSlug,
			marketSlug: eventSlug,
			question: `Will ${eventSlug}?`,
			category: "weather_daily",
			outcomes: ["Yes", "No"],
			tokenIds: [`yes-${rank}`, `no-${rank}`],
			endDateIso: new Date(NOW + 12 * 3_600_000).toISOString(),
			mid: 0.5,
			liquidityUsd: 1_000,
			metrics: {
				dailyRateUsd: 20,
				maxSpreadCents: 4.5,
				minSizeShares,
				netExpectedDailyUsd: 5 - rank * 0.1,
				spreadCents: 2,
				hoursToExpiry: 12,
			},
		};
	}

	function makeGuard(getRemainingUsd: () => number): AssignmentRiskGuard {
		return {
			refuseBeforeRead: () => null,
			read: async () => ({
				nightStartMs: NOW - 3_600_000,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			}),
			readingArrived: (reading) => ({ kind: "admit", reading }),
			readFailed: () => ({ kind: "refuse", reason: "read_failed" }),
			recordHalt: () => {},
			haltReason: () => null,
			slotCapUsd: (configuredMarketCapUsd, targetLiveSlots) =>
				Math.min(
					configuredMarketCapUsd,
					Math.max(0, getRemainingUsd()) /
						Math.max(1, Math.floor(targetLiveSlots)),
				),
		};
	}

	function makePolicy(args?: {
		maxMarkets?: number;
		marketCapUsd?: number;
		sizeShares?: number;
		kind?: "rewards_ranked_universe" | "condition";
	}) {
		const marketCapUsd = args?.marketCapUsd ?? 25;
		const sizeShares = args?.sizeShares ?? 20;
		return RewardsMakerControlPolicySchema.parse({
			market:
				args?.kind === "condition"
					? { kind: "condition", conditionId: COND_A }
					: {
							kind: "rewards_ranked_universe",
							version: "rewards-ranker/v1",
							scoringSlotCapUsd: marketCapUsd,
						},
			config: baseConfig({ marketCapUsd, sizeShares }),
			maxMarkets: args?.maxMarkets ?? 1,
			risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 200 },
		});
	}

	function lastSlateLog(logger: ReturnType<typeof noopLogger>) {
		const calls = logger.info.mock.calls as Array<
			[Record<string, unknown>, string]
		>;
		return calls.at(-1)?.[0];
	}

	it("evicts filled market_cap_reached slots at viable cap, rotates to next city, and avoids re-admission at same cap", async () => {
		const candidates = [
			makeCandidate(COND_A, "city-a", 1),
			makeCandidate(COND_B, "city-b", 2),
		];
		const reporters = new Map<
			string,
			(reason: string, diagnostics?: Readonly<Record<string, unknown>>) => void
		>();
		const stopped: string[] = [];
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 1 }),
			guard: makeGuard(() => 100),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async ({ candidate, reportSlotReason }) => {
				if (reportSlotReason)
					reporters.set(candidate.conditionId, reportSlotReason);
				return {
					updateCandidate: () => {},
					stop: async () => {
						stopped.push(candidate.conditionId);
					},
				};
			},
			logger,
			pollMs: 600_000,
			minRepollIntervalMs: 0,
			now: () => NOW,
		});

		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		expect(lane.activeConditionIds()).toEqual([COND_A]);

		reporters.get(COND_A)?.("market_cap_reached", { heldCostUsd: 10 });
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_B]));
		expect(stopped).toEqual([COND_A]);
		expect(lastSlateLog(logger)).toMatchObject({
			evicted_reasons: { market_cap_exhausted: 1 },
			cap_exhausted_count: 1,
		});

		await lane.pollNow();
		expect(lane.activeConditionIds()).toEqual([COND_B]);
		await lane.stop();
	});

	it("ignores flat heldCostUsd=0, missing diagnostics, NaN, and tight effectiveCapUsd < minViableSlotUsd", async () => {
		let remainingUsd = 100;
		const reporters = new Map<
			string,
			(reason: string, diagnostics?: Readonly<Record<string, unknown>>) => void
		>();
		const stopSlot = vi.fn(async () => {});
		let polls = 0;
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 1, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => remainingUsd),
			getCandidates: async () => {
				polls += 1;
				return {
					selectorVersion: "rewards-ranker/v1",
					candidates: [
						makeCandidate(COND_A, "city-a", 1),
						makeCandidate(COND_B, "city-b", 2),
					],
				};
			},
			startSlot: async ({ candidate, reportSlotReason }) => {
				if (reportSlotReason)
					reporters.set(candidate.conditionId, reportSlotReason);
				return { updateCandidate: () => {}, stop: stopSlot };
			},
			logger,
			pollMs: 600_000,
			minRepollIntervalMs: 0,
			now: () => NOW,
		});

		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		const pollsAfterBoot = polls;
		reporters.get(COND_A)?.("market_cap_reached");
		reporters.get(COND_A)?.("market_cap_reached", { heldCostUsd: 0 });
		reporters.get(COND_A)?.("market_cap_reached", { heldCostUsd: Number.NaN });
		await new Promise((r) => setTimeout(r, 20));
		expect(polls).toBe(pollsAfterBoot);
		expect(stopSlot).not.toHaveBeenCalled();
		expect(lastSlateLog(logger)).toMatchObject({ cap_exhausted_count: 0 });
		await lane.stop();

		// Now test tight effectiveCapUsd ($15 < minViableSlotUsd $20) ignores even heldCostUsd > 0
		remainingUsd = 15;
		const tightReporters = new Map<
			string,
			(reason: string, diagnostics?: Readonly<Record<string, unknown>>) => void
		>();
		let tightPolls = 0;
		const tightStop = vi.fn(async () => {});
		const tightLane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 1, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => remainingUsd),
			getCandidates: async () => {
				tightPolls += 1;
				return {
					selectorVersion: "rewards-ranker/v1",
					candidates: [
						makeCandidate(COND_A, "city-a", 1),
						makeCandidate(COND_B, "city-b", 2),
					],
				};
			},
			startSlot: async ({ candidate, reportSlotReason }) => {
				if (reportSlotReason) {
					tightReporters.set(candidate.conditionId, reportSlotReason);
				}
				return { updateCandidate: () => {}, stop: tightStop };
			},
			logger: noopLogger(),
			pollMs: 600_000,
			minRepollIntervalMs: 0,
			now: () => NOW,
		});
		await vi.waitFor(() =>
			expect(tightLane.hasInitialPollCompleted()).toBe(true),
		);
		const tightPollsAfterBoot = tightPolls;
		tightReporters.get(COND_A)?.("market_cap_reached", { heldCostUsd: 12 });
		await new Promise((r) => setTimeout(r, 20));
		expect(tightPolls).toBe(tightPollsAfterBoot);
		expect(tightStop).not.toHaveBeenCalled();
		await tightLane.stop();
	});

	it("evicts exhausted frozen $22 slot on 2 -> 1 step-down ($44 -> $34, new cap $25) and auto-unlocks at $25 (Rev 2 B1)", async () => {
		let remainingUsd = 44;
		const candidates = [
			makeCandidate(COND_A, "city-a", 1),
			makeCandidate(COND_B, "city-b", 2),
		];
		const reporters = new Map<
			string,
			(reason: string, diagnostics?: Readonly<Record<string, unknown>>) => void
		>();
		const startedCaps: Array<{ id: string; cap: number }> = [];
		const stopped: string[] = [];
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 2, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => remainingUsd),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates,
			}),
			startSlot: async ({
				candidate,
				effectiveMarketCapUsd,
				reportSlotReason,
			}) => {
				startedCaps.push({
					id: candidate.conditionId,
					cap: effectiveMarketCapUsd,
				});
				if (reportSlotReason)
					reporters.set(candidate.conditionId, reportSlotReason);
				return {
					updateCandidate: () => {},
					stop: async () => {
						stopped.push(candidate.conditionId);
					},
				};
			},
			logger,
			pollMs: 600_000,
			minRepollIntervalMs: 0,
			now: () => NOW,
		});

		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		expect(startedCaps).toEqual([
			{ id: COND_A, cap: 22 },
			{ id: COND_B, cap: 22 },
		]);

		// Slot A fills $10 -> remaining drops 44 -> 34 -> next poll steps 2 -> 1 (effectiveMarketCapUsd = 25 > frozen 22).
		// Frozen entry.effectiveCapUsd = 22 MUST still trigger eviction of Slot A!
		remainingUsd = 34;
		reporters.get(COND_A)?.("market_cap_reached", { heldCostUsd: 10 });
		await vi.waitFor(() => expect(stopped).toEqual([COND_A]));
		expect(lane.activeConditionIds()).toEqual([COND_B]);
		expect(lastSlateLog(logger)).toMatchObject({
			target_slots: 1,
			slot_cap_usd: 25,
			evicted_reasons: { market_cap_exhausted: 1 },
			cap_exhausted_count: 1,
		});

		// Once Slot B exits and new cap is $25 (> recorded $22), Slot A unlocks automatically at $25!
		reporters.get(COND_B)?.("weather_floor_eliminated");
		await vi.waitFor(() => expect(lane.activeConditionIds()).toEqual([COND_A]));
		expect(startedCaps.at(-1)).toEqual({ id: COND_A, cap: 25 });
		await lane.stop();
	});

	it("skips unaffordable minSizeShares candidates at admission (NB-1)", async () => {
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 2, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => 100),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: [
					makeCandidate(COND_A, "expensive-a", 1, 30),
					makeCandidate(COND_B, "affordable-b", 2, 25),
					makeCandidate(COND_C, "affordable-c", 3, 20),
				],
			}),
			startSlot: async () => ({
				updateCandidate: () => {},
				stop: async () => {},
			}),
			logger,
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		expect(lane.activeConditionIds()).toEqual([COND_B, COND_C]);
		await lane.stop();
	});

	it("forwards decision.diagnostics in runtime decide() only (not frameCancels) and keeps condition mode untouched", async () => {
		const observed: Array<{
			reason: string;
			diagnostics?: Readonly<Record<string, unknown>>;
		}> = [];
		const rt = createRewardsMakerRuntime({
			assignment: {
				assignmentId: "rewards-maker:test",
				billingAccountId: "acct-1",
				createdByUserId: "usr-1",
				conditionId: COND_A,
				yesTokenId: "yes-tok",
				noTokenId: "no-tok",
				config: baseConfig({ marketCapUsd: 25, sizeShares: 20 }),
			},
			targetId: `rewards-maker:${COND_A}`,
			implementationRevision: REVISION,
			facts: {
				current: () => ({
					conditionId: COND_A,
					yesTokenId: "yes-tok",
					noTokenId: "no-tok",
					tickSize: 0.01,
					acceptingOrders: true,
					minOrderUsdc: 1,
					rewardsMaxSpreadCents: 4.5,
					rewardsMinSizeShares: 20,
					weatherFloor: null,
					yesBook: { bestBid: 0.48, bestAsk: 0.52 },
					noBook: { bestBid: 0.48, bestAsk: 0.52 },
					endDateMs: NOW + 12 * 3_600_000,
					bookObservedAtMs: NOW - 1_000,
					metadataObservedAtMs: NOW - 1_000,
					weatherObservedAtMs: null,
				}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [
				{
					target_id: `rewards-maker:${COND_A}`,
					token_id: "yes-tok",
					executed_shares: 25,
					executed_usdc: 20,
				},
			],
			onDecisionReason: (reason, diagnostics) => {
				observed.push({ reason, diagnostics });
				throw new Error("observer_boom");
			},
			now: () => NOW,
		});
		await rt.refreshAccount();

		const fc = rt.frameCancels({
			nowMs: NOW,
			ownOrders: [
				{
					orderId: "ord-1",
					tokenId: "yes-tok",
					outcome: "YES",
					limitPrice: 0.48,
					shares: 20,
					placedAtMs: NOW - 5_000,
				},
			],
		});
		expect(fc?.reason).toBe("market_cap_reached");
		expect(observed).toEqual([]);

		const d = await rt.decide({
			correlationId: "corr-1",
			nowMs: NOW,
			ownOrders: [],
			ownFills: [],
		});
		expect(d.reason).toBe("market_cap_reached");
		expect(observed).toHaveLength(1);
		expect(observed[0]?.reason).toBe("market_cap_reached");
		expect(observed[0]?.diagnostics).toMatchObject({ heldCostUsd: 20 });

		// condition mode must never receive reportSlotReason or evict on market_cap_reached
		let sawReporter = false;
		const condLane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({
				kind: "condition",
				marketCapUsd: 25,
				sizeShares: 20,
			}),
			guard: makeGuard(() => 100),
			getCandidates: async () => ({
				selectorVersion: "rewards-ranker/v1",
				candidates: [makeCandidate(COND_A, "city-a", 1)],
			}),
			startSlot: async ({ reportSlotReason }) => {
				sawReporter = reportSlotReason !== undefined;
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger: noopLogger(),
			pollMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() =>
			expect(condLane.hasInitialPollCompleted()).toBe(true),
		);
		expect(sawReporter).toBe(false);
		await condLane.stop();
	});

	it("bounds capExhaustedCapUsd to MAX_ELIMINATED_CONDITIONS (1000) via FIFO eviction", async () => {
		const total = 1005;
		const ids = Array.from(
			{ length: total },
			(_, i) => `0x${i.toString(16).padStart(64, "0")}`,
		);
		const candidates = ids.map((id, i) => ({
			...makeCandidate(id, `city-${i}`, i + 1),
			metrics: {
				...makeCandidate(id, `city-${i}`, i + 1).metrics,
				netExpectedDailyUsd: 5,
			},
		}));
		let idx = 0;
		const reporters = new Map<
			string,
			(reason: string, diagnostics?: Readonly<Record<string, unknown>>) => void
		>();
		const logger = noopLogger();
		const lane = startRewardsMakerLane({
			billingAccountId: "acct-1",
			assignmentId: "rewards-maker:test",
			policy: makePolicy({ maxMarkets: 1, marketCapUsd: 25, sizeShares: 20 }),
			guard: makeGuard(() => 100),
			getCandidates: async () => {
				const cand = candidates[idx];
				return {
					selectorVersion: "rewards-ranker/v1",
					candidates: cand ? [cand] : [],
				};
			},
			startSlot: async ({ candidate, reportSlotReason }) => {
				if (reportSlotReason) {
					reporters.set(candidate.conditionId, reportSlotReason);
				}
				return { updateCandidate: () => {}, stop: async () => {} };
			},
			logger,
			pollMs: 600_000,
			minRepollIntervalMs: 600_000,
			now: () => NOW,
		});
		await vi.waitFor(() => expect(lane.hasInitialPollCompleted()).toBe(true));
		for (let i = 0; i < total - 1; i += 1) {
			const id = ids[i];
			if (!id) break;
			idx = i + 1;
			reporters.get(id)?.("market_cap_reached", { heldCostUsd: 10 });
			await lane.pollNow();
		}
		expect(lane.activeConditionIds()).toEqual([ids[total - 1]]);
		expect(lastSlateLog(logger)?.cap_exhausted_count).toBe(1_000);
		await lane.stop();
	});
});

describe("Wave 6 — bounded Avellaneda-Stoikov inventory skew (rewards-maker/v2, task.1791071359)", () => {
	const wideBookInput = (overrides: Partial<RewardsMakerInput> = {}) =>
		baseInput({
			rewardsMaxSpreadCents: 4.5,
			yesBook: { bestBid: 0.48, bestAsk: 0.52 },
			noBook: { bestBid: 0.48, bestAsk: 0.52 },
			...overrides,
		});

	it("leaves flat inventory (netYes === 0) unskewed with skewSteps = 0", () => {
		const plan = planRewardsMakerQuotes({
			input: wideBookInput({ holdings: [] }),
			config: baseConfig({
				sizeShares: 20,
				marketCapUsd: 40,
				maxInventorySkewShares: 25,
			}),
		});
		expect(plan.status).toBe("ready");
		expect(plan.diagnostics.netYes).toBe(0);
		expect(plan.diagnostics.skewSteps).toBe(0);
		expect(plan.orders.find((o) => o.outcome === "YES")?.limitPrice).toBe(0.48);
		expect(plan.orders.find((o) => o.outcome === "NO")?.limitPrice).toBe(0.48);
	});

	it("shifts heavy leg back 1c (1 clip) / 2c (capped at >=2 clips) and tightens hedge leg 1c symmetrically", () => {
		const cfg = baseConfig({
			sizeShares: 20,
			marketCapUsd: 60,
			maxInventorySkewShares: 50,
		});

		const longYes1 = planRewardsMakerQuotes({
			input: wideBookInput({
				holdings: [{ tokenId: "yes-token", shares: 20, costUsdc: 9.6 }],
			}),
			config: cfg,
		});
		expect(longYes1.status).toBe("ready");
		expect(longYes1.diagnostics.netYes).toBe(20);
		expect(longYes1.diagnostics.skewSteps).toBe(1);
		expect(longYes1.orders.find((o) => o.outcome === "YES")?.limitPrice).toBe(
			0.47,
		);
		expect(longYes1.orders.find((o) => o.outcome === "NO")?.limitPrice).toBe(
			0.49,
		);

		const longYes3 = planRewardsMakerQuotes({
			input: wideBookInput({
				holdings: [{ tokenId: "yes-token", shares: 60, costUsdc: 28.8 }],
				rewardsMaxSpreadCents: 6,
				yesBook: { bestBid: 0.48, bestAsk: 0.52 },
				noBook: { bestBid: 0.48, bestAsk: 0.52 },
			}),
			config: baseConfig({
				sizeShares: 20,
				marketCapUsd: 60,
				maxInventorySkewShares: 80,
			}),
		});
		expect(longYes3.status).toBe("ready");
		expect(longYes3.diagnostics.skewSteps).toBe(2);
		expect(longYes3.orders.find((o) => o.outcome === "YES")?.limitPrice).toBe(
			0.46,
		);
		expect(longYes3.orders.find((o) => o.outcome === "NO")?.limitPrice).toBe(
			0.49,
		);

		const longNo1 = planRewardsMakerQuotes({
			input: wideBookInput({
				holdings: [{ tokenId: "no-token", shares: 20, costUsdc: 9.6 }],
			}),
			config: cfg,
		});
		expect(longNo1.status).toBe("ready");
		expect(longNo1.diagnostics.netYes).toBe(-20);
		expect(longNo1.diagnostics.skewSteps).toBe(1);
		expect(longNo1.orders.find((o) => o.outcome === "NO")?.limitPrice).toBe(
			0.47,
		);
		expect(longNo1.orders.find((o) => o.outcome === "YES")?.limitPrice).toBe(
			0.49,
		);
	});

	it("tightens the hedge leg by 1c under single-sided skew while respecting mid/ask/band/sub-unit clamps", () => {
		const singleSided = planRewardsMakerQuotes({
			input: wideBookInput({
				holdings: [{ tokenId: "yes-token", shares: 20, costUsdc: 9.6 }],
			}),
			config: baseConfig({
				sizeShares: 20,
				marketCapUsd: 25,
				maxInventorySkewShares: 5,
			}),
		});
		expect(singleSided.status).toBe("ready");
		expect(singleSided.reason).toBe("inventory_skew_single_side");
		expect(singleSided.orders).toHaveLength(1);
		expect(singleSided.orders[0]?.outcome).toBe("NO");
		expect(singleSided.orders[0]?.limitPrice).toBe(0.49);

		// Tight 1c spread (0.495/0.505 -> mid 0.50, bids at 0.48) with maxSpread 2.5c:
		// heavy retreat 0.48 - 0.01 = 0.47 is >= 2.5c from mid (blocked); hedge 0.48 + 0.01 = 0.49 stays valid.
		const clampedHeavy = planRewardsMakerQuotes({
			input: wideBookInput({
				rewardsMaxSpreadCents: 2.5,
				yesBook: { bestBid: 0.49, bestAsk: 0.51 },
				noBook: { bestBid: 0.49, bestAsk: 0.51 },
				holdings: [{ tokenId: "yes-token", shares: 20, costUsdc: 9.6 }],
			}),
			config: baseConfig({
				sizeShares: 20,
				marketCapUsd: 60,
				maxInventorySkewShares: 50,
				quoteOffsetFraction: 0.8,
				maxQuoteOffsetCents: 2,
			}),
		});
		expect(clampedHeavy.status).toBe("ready");
		expect(
			clampedHeavy.orders.find((o) => o.outcome === "YES")?.limitPrice,
		).toBe(0.48);
		expect(
			clampedHeavy.orders.find((o) => o.outcome === "NO")?.limitPrice,
		).toBe(0.49);
		expect(
			(clampedHeavy.orders.find((o) => o.outcome === "YES")?.limitPrice ?? 0) +
				(clampedHeavy.orders.find((o) => o.outcome === "NO")?.limitPrice ?? 0),
		).toBeLessThanOrEqual(0.99 + 1e-9);
	});

	it("preserves cent-invariant 1c/2c skew parity at scale=100 (tick=0.01) and scale=1000 (tick=0.001)", () => {
		const cfg = baseConfig({
			sizeShares: 20,
			marketCapUsd: 60,
			maxInventorySkewShares: 80,
		});
		const run = (tickSize: number, shares: number) =>
			planRewardsMakerQuotes({
				input: wideBookInput({
					tickSize,
					rewardsMaxSpreadCents: 6,
					holdings: [{ tokenId: "yes-token", shares, costUsdc: 9.6 }],
				}),
				config: cfg,
			});

		for (const [shares, expectedYes, expectedNo] of [
			[20, 0.47, 0.49],
			[40, 0.46, 0.49],
		] as const) {
			const p100 = run(0.01, shares);
			const p1000 = run(0.001, shares);
			expect(p100.status).toBe("ready");
			expect(p1000.status).toBe("ready");
			expect(p100.orders.find((o) => o.outcome === "YES")?.limitPrice).toBe(
				expectedYes,
			);
			expect(p1000.orders.find((o) => o.outcome === "YES")?.limitPrice).toBe(
				expectedYes,
			);
			expect(p100.orders.find((o) => o.outcome === "NO")?.limitPrice).toBe(
				expectedNo,
			);
			expect(p1000.orders.find((o) => o.outcome === "NO")?.limitPrice).toBe(
				expectedNo,
			);
		}
	});

	it("re-keys REWARDS_MAKER_PLANNER_DIGEST cleanly from rewards-maker/v1", () => {
		const def = ALGORITHM_DEFINITIONS[REWARDS_MAKER_ALGORITHM_ID];
		expect(def.codeVersion).toBe("rewards-maker/v2");
		expect(REWARDS_MAKER_PLANNER_DIGEST).not.toBe(
			"sha256:6f067465f30e7e6de70143a5c9362b52759dc4dcb473175022b911edfdc10a87",
		);
	});

	it("enforces ABSENT_IS_OLD, strict dual-token regimeFreezeEnabled, and Gate 5 scale parity", () => {
		const snapFor = (
			mode: "chop" | "warmup" | "toxic",
			atMs = NOW,
		): StreamingFeatureSnapshot => {
			const eng = createStreamingFeatureEngine();
			const n = mode === "warmup" ? 6 : 20;
			for (let i = 0; i < n; i++) {
				const t = atMs - (n - 1 - i) * (mode === "toxic" ? 500 : 5_000);
				const bid = mode === "toxic" ? (i % 2 === 0 ? 0.45 : 0.5) : 0.49;
				eng.observeBook(
					{
						observedAtMs: t,
						bestBid: bid,
						bestBidShares: 100,
						bestAsk: bid + 0.02,
						bestAskShares: 100,
					},
					t,
				);
			}
			return eng.snapshot(atMs);
		};

		// ABSENT_IS_OLD: default config omits regimeFreezeEnabled; split/join round-trips cleanly.
		expect(DEFAULT_REWARDS_MAKER_CONFIG.regimeFreezeEnabled).toBeUndefined();
		const def = ALGORITHM_DEFINITIONS[REWARDS_MAKER_ALGORITHM_ID];
		const bare = baseInput();
		const sBare = def.splitInput(bare);
		expect("yesFeatures" in (sBare.runFacts as Record<string, unknown>)).toBe(
			false,
		);
		expect(def.joinInput(sBare.facts, sBare.runFacts)).toEqual(bare);

		const chopSnap = snapFor("chop");
		const warmSnap = snapFor("warmup");
		const toxicSnap = snapFor("toxic");
		const staleSnap = snapFor("chop", NOW - 60_000);

		const cfg = baseConfig({ regimeFreezeEnabled: true });
		// Strict dual-token: missing noFeatures fails closed.
		const oneToken = planRewardsMakerWithFeatures({
			input: { ...baseInput(), yesFeatures: chopSnap, noFeatures: null },
			config: cfg,
		});
		expect(oneToken.status).toBe("skipped");
		expect(oneToken.reason).toBe("regime_freeze");

		// Stale second token fails closed.
		const staleSecond = planRewardsMakerWithFeatures({
			input: { ...baseInput(), yesFeatures: chopSnap, noFeatures: staleSnap },
			config: cfg,
		});
		expect(staleSecond.reason).toBe("regime_freeze");

		// Warmup abstains.
		const warming = planRewardsMakerWithFeatures({
			input: { ...baseInput(), yesFeatures: chopSnap, noFeatures: warmSnap },
			config: cfg,
		});
		expect(warming.reason).toBe("regime_freeze");

		// Toxic regime cancels open orders with regime_freeze.
		const toxic = planRewardsMakerWithFeatures({
			input: {
				...baseInput({
					openOrders: [
						{
							orderId: "o1",
							tokenId: "yes-token",
							side: "BUY",
							price: 0.48,
							shares: 10,
							placedAtMs: NOW - 1_000,
						},
					],
				}),
				yesFeatures: toxicSnap,
				noFeatures: chopSnap,
			},
			config: cfg,
		});
		expect(toxic.status).toBe("skipped");
		expect(toxic.reason).toBe("regime_freeze");
		expect(toxic.cancellations).toEqual([
			{ orderId: "o1", tokenId: "yes-token", reason: "regime_freeze" },
		]);

		// Calm dual-token quotes identically at scale=100 and scale=1000 via definition seam.
		const calm100 = def.decide(
			{
				...baseInput({ tickSize: 0.01 }),
				yesFeatures: chopSnap,
				noFeatures: chopSnap,
			},
			cfg,
		);
		const calm1000 = def.decide(
			{
				...baseInput({ tickSize: 0.001 }),
				yesFeatures: chopSnap,
				noFeatures: chopSnap,
			},
			cfg,
		);
		expect(calm100.status).toBe("ready");
		expect(calm1000.status).toBe("ready");
		expect(calm100.orders.map((o) => o.limit_price)).toEqual(
			calm1000.orders.map((o) => o.limit_price),
		);
	});
});
