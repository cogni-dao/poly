import net from "node:net";
import { MAKER_OBSERVATION_TTL_MS } from "@cogni/poly-node-contracts";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
	createMakerControlFence,
	createMakerControlStore,
} from "@/features/algorithms/market-maker/runtime";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

describe("maker control store readDb isolation (bug.5141)", () => {
	it("routes listMakerControls and getControl to readDb.$client instead of writer db", async () => {
		const writerExecute = vi.fn();
		const writerClient = Object.assign(vi.fn(), {});
		const readClient = Object.assign(
			vi.fn(async () => [
				{
					billing_account_id: "acct",
					environment: "candidate-a",
					algorithm_id: "poly.market-maker.two-sided",
					desired_enabled: 1,
					revision: 2,
					config: VALID_POLICY,
					risk_start: new Date(0),
					updated_at: new Date(0),
					halt_night_loss_stop_usd: "15",
				},
			]),
			{},
		);
		const store = createMakerControlStore(
			{ execute: writerExecute, $client: writerClient } as never,
			{ $client: readClient } as never,
		);
		const list = await store.listMakerControls("candidate-a");
		expect(list).toHaveLength(1);
		expect(list[0]?.haltNightLossStopUsd).toBe(15);
		const single = await store.getControl(
			"acct",
			"candidate-a",
			"poly.market-maker.two-sided",
		);
		expect(single).toEqual({ desiredEnabled: true, revision: 2 });
		expect(readClient).toHaveBeenCalledTimes(2);
		expect(writerClient).not.toHaveBeenCalled();
		expect(writerExecute).not.toHaveBeenCalled();
	});

	it("writes setHaltState through writerDb with revision fence and reads getObservation from readDb.$client", async () => {
		const writerExecute = vi.fn(async (_statement: SQL) => [
			{ owned: true, changed: true },
		]);
		const writerClient = Object.assign(vi.fn(), {});
		const observedAt = new Date("2026-12-17T00:00:00.000Z");
		const readClient = Object.assign(
			vi.fn(async () => [
				{
					observed_revision: 4,
					leader_epoch: 2,
					build_sha: "sha-123",
					stop_status: "ENABLED",
					observed_at: observedAt,
					halt_reason: "night_loss_stop",
					halt_night_start_ms: "1700000000000",
					halt_revision: 4,
					halt_risk_start_ms: null,
					halt_loss_budget_usd: null,
					halt_night_loss_stop_usd: "15",
				},
			]),
			{},
		);
		const store = createMakerControlStore(
			{
				transaction: (run: (tx: unknown) => unknown) =>
					run({
						execute: vi
							.fn()
							.mockResolvedValueOnce([])
							.mockImplementation(writerExecute),
					}),
				$client: writerClient,
			} as never,
			{ $client: readClient } as never,
		);
		const key = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
		};
		await store.setHaltState?.(key, {
			reason: "night_loss_stop",
			nightStartMs: 1_700_000_000_000,
			revision: 4,
			riskStartMs: null,
			lossBudgetUsd: null,
			nightLossStopUsd: 15,
			leaderEpoch: 2,
			buildSha: "sha-123",
		});
		expect(writerExecute).toHaveBeenCalledTimes(1);
		const serializedSql = JSON.stringify(writerExecute.mock.calls[0]?.[0]);
		expect(serializedSql).toContain("poly_algorithm_controls");
		expect(serializedSql).toContain("and revision =");
		expect(serializedSql).toContain(
			"halt_night_loss_stop_usd = excluded.halt_night_loss_stop_usd",
		);
		expect(serializedSql).toContain(
			"poly_algorithm_observations.observed_revision <= excluded.halt_revision",
		);
		const obs = await store.getObservation?.(key);
		expect(obs).toMatchObject({
			observedRevision: 4,
			stopStatus: "ENABLED",
			haltReason: "night_loss_stop",
			haltNightStartMs: 1_700_000_000_000,
			haltRevision: 4,
			haltNightLossStopUsd: 15,
		});
		expect(readClient).toHaveBeenCalledTimes(1);
		expect(writerClient).not.toHaveBeenCalled();
	});

	it("keeps nightly writes atomic and revision fenced while heartbeats leave halt evidence untouched", async () => {
		const dialect = new PgDialect();
		const statements: Array<ReturnType<PgDialect["sqlToQuery"]>> = [];
		const heartbeatWrite = vi.fn(async (text: string, params: unknown[]) => {
			statements.push({ sql: text, params });
			return [{ owned: true, changed: true }];
		});
		const store = createMakerControlStore({
			$client: { unsafe: heartbeatWrite },
			transaction: (run: (tx: unknown) => unknown) =>
				run({
					execute: async (statement: SQL) => {
						statements.push(dialect.sqlToQuery(statement));
						return [{ owned: true, changed: true }];
					},
				}),
		} as never);
		const key = {
			billingAccountId: "acct",
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
		};
		for (const revision of [24, 27]) {
			await store.setHaltState(key, {
				reason: "night_loss_stop",
				nightStartMs: 1_700_000_000_000,
				revision,
				riskStartMs: 1_600_000_000_000,
				lossBudgetUsd: 50,
				nightLossStopUsd: 15,
			});
			expect(requiredStatement(statements.at(-2)).sql).toContain(
				"set_config('lock_timeout','1000ms',true)",
			);
			const statement = requiredStatement(statements.at(-1));
			// Even a delayed old-revision write must pass the current control CAS.
			expect(statement.sql).toMatch(
				/where billing_account_id = \$\d+\s+and environment = \$\d+\s+and algorithm_id = \$\d+\s+and revision = \$\d+/,
			);
			expect(statement.params.slice(0, 4)).toEqual([
				key.billingAccountId,
				key.environment,
				key.algorithmId,
				revision,
			]);
			expect(statement.sql).toContain(
				"poly_algorithm_observations.observed_revision <= excluded.halt_revision",
			);
			expect(statement.sql).toContain("halt_reason = excluded.halt_reason");
			expect(statement.sql).toContain(
				"halt_night_loss_stop_usd = excluded.halt_night_loss_stop_usd",
			);
			expect(statement.params).toContain(15);
		}
		await store.setObservation(key, {
			observedRevision: 27,
			leaderEpoch: 2,
			buildSha: "new-build",
			stopStatus: "ENABLED",
			observedAt: new Date(),
		});
		expect(heartbeatWrite).toHaveBeenCalledTimes(1);
		expect(statements).toHaveLength(5);
		const heartbeat = requiredStatement(statements.at(-1));
		expect(heartbeat.sql).toContain("for share");
		expect(heartbeat.sql).toContain("maker_writer_id");
		expect(heartbeat.sql).toContain("set_config('lock_timeout'");
		expect(heartbeat.sql).not.toContain("halt_");
		for (const reason of [null, "loss_budget_spent"]) {
			await store.setHaltState(key, {
				reason,
				nightStartMs: null,
				revision: 27,
				riskStartMs: 1_600_000_000_000,
				lossBudgetUsd: 50,
				nightLossStopUsd: null,
			});
			expect(requiredStatement(statements.at(-1)).sql).toContain(
				"halt_night_loss_stop_usd = excluded.halt_night_loss_stop_usd",
			);
			expect(requiredStatement(statements.at(-1)).params.at(-1)).toBeNull();
		}
		function requiredStatement<T>(statement: T | undefined): T {
			if (!statement) throw new Error("missing captured statement");
			return statement;
		}
	});

	it.each([null, undefined, "NaN", "Infinity"])(
		"keeps unavailable legacy nightly limit %s unknown on readback",
		async (threshold) => {
			const readClient = Object.assign(
				vi.fn(async () => [
					{
						observed_revision: 27,
						leader_epoch: 2,
						build_sha: "sha",
						stop_status: "ENABLED",
						observed_at: new Date(),
						halt_reason: "night_loss_stop",
						halt_night_start_ms: "1700000000000",
						halt_night_loss_stop_usd: threshold,
					},
				]),
				{},
			);
			const store = createMakerControlStore(
				{} as never,
				{ $client: readClient } as never,
			);
			const observation = await store.getObservation({
				billingAccountId: "acct",
				environment: "candidate-a",
				algorithmId: "poly.market-maker.two-sided",
			});
			expect(observation?.haltNightLossStopUsd).toBeNull();
		},
	);
});

describe("maker control dispatch fence", () => {
	it("fails closed before a read, after Off, and when the snapshot becomes stale", () => {
		let now = 1000;
		const fence = createMakerControlFence(() => now);
		expect(fence.allows("account", 1)).toBe(false);
		fence.update("account", { enabled: true, revision: 1 });
		expect(fence.allows("account", 1)).toBe(true);
		expect(fence.allows("other", 1)).toBe(false);
		expect(fence.allows("account", 2)).toBe(false);
		now = 6001;
		expect(fence.allows("account", 1)).toBe(false);
		fence.update("account", { enabled: false, revision: 2 });
		expect(fence.allows("account", 2)).toBe(false);
	});
});

const VALID_POLICY = {
	market: { kind: "ranked_universe" as const, liveSlots: 1, paperSlots: 0 },
	config: {
		pairSum: 0.99,
		levels: 1 as const,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 10,
		marketCapUsd: 20,
		realizedLegCap: false,
	},
	maxMarkets: 1,
	risk: {
		nightLossStopUsd: 30,
		lossBudgetUsd: 100,
		maxOpenCostUsd: 100,
	},
};

describe("algorithm control command", () => {
	it("projects poly.account.algorithms-apply.v1 cleanly via z.toJSONSchema", async () => {
		const { z } = await import("zod");
		const { polyAccountWriteAlgorithmsOperation } = await import(
			"@cogni/poly-node-contracts"
		);
		const { accountWriteDiscoveryActions } = await import(
			"@/features/capability-plane/discovery"
		);
		const schema = z.toJSONSchema(polyAccountWriteAlgorithmsOperation.input);
		expect(schema).toHaveProperty("oneOf");
		expect(JSON.stringify(schema)).toContain("configure");
		expect(JSON.stringify(schema)).toContain("enable");
		expect(JSON.stringify(schema)).toContain("disable");
		expect(JSON.stringify(schema)).toContain("sports");
		const actions = accountWriteDiscoveryActions("https://poly.example.com");
		expect(actions.applyAlgorithm?.inputSchema).toBeDefined();
		expect(actions.applyCopySetup?.summary).toContain("DEPRECATED");
	});
	it("accepts ranked_universe with optional sports allowlist and preserves omitted compatibility", async () => {
		const { MarketMakerControlPolicySchema } = await import(
			"@cogni/poly-node-contracts"
		);
		expect(MarketMakerControlPolicySchema.safeParse(VALID_POLICY).success).toBe(
			true,
		);
		const withSports = MarketMakerControlPolicySchema.safeParse({
			...VALID_POLICY,
			market: {
				kind: "ranked_universe",
				liveSlots: 5,
				paperSlots: 0,
				sports: ["dota2", " itf ", "cricbbl"],
			},
		});
		expect(withSports.success).toBe(true);
		if (
			withSports.success &&
			withSports.data.market.kind === "ranked_universe"
		) {
			expect(withSports.data.market.sports).toEqual([
				"dota2",
				"itf",
				"cricbbl",
			]);
		}
		expect(
			MarketMakerControlPolicySchema.safeParse({
				...VALID_POLICY,
				market: {
					kind: "ranked_universe",
					liveSlots: 5,
					paperSlots: 0,
					sports: [],
				},
			}).success,
		).toBe(false);
		expect(
			MarketMakerControlPolicySchema.safeParse({
				...VALID_POLICY,
				market: {
					kind: "ranked_universe",
					liveSlots: 5,
					paperSlots: 0,
					sports: ["   "],
				},
			}).success,
		).toBe(false);
	});
	it("refuses stale revisions before writing", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{ environment: "candidate-a", revision: 3, desired_enabled: 1 },
			]);
		const result = await createAlgorithmApplyHandler("candidate-a")(
			{ execute } as never,
			{
				billing_account_id: "account",
				algorithm_id: "poly.market-maker.two-sided",
				action: "disable",
				expected_revision: 2,
				idempotency_key: "key",
			},
			{
				accountId: "account",
				principalId: "actor",
				access: { accessKind: "owner", grantId: null },
			},
		);
		expect(result).toEqual({
			status: "conflict",
			code: "revision_conflict",
			message: "Refresh the algorithm settings before changing them",
		});
		expect(execute).toHaveBeenCalledTimes(2);
	});
	it("replays the original command regardless of jsonb key ordering", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const input = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "disable" as const,
			expected_revision: 2,
			idempotency_key: "key",
		};
		const execute = vi.fn().mockResolvedValueOnce([
			{
				request: {
					action: "disable",
					idempotency_key: "key",
					expected_revision: 2,
					algorithm_id: input.algorithm_id,
					billing_account_id: "account",
				},
				result: { revision: 3, status: "accepted" },
			},
		]);
		const result = await createAlgorithmApplyHandler("candidate-a")(
			{ execute } as never,
			input,
			{
				accountId: "account",
				principalId: "actor",
				access: { accessKind: "owner", grantId: null },
			},
		);
		expect(result).toEqual({
			status: "ok",
			data: { revision: 3, status: "accepted" },
		});
		expect(execute).toHaveBeenCalledTimes(1);
	});
});

describe("maker configure, enable, disable and idempotency", () => {
	const context = {
		accountId: "account",
		principalId: "actor",
		access: { accessKind: "owner" as const, grantId: null },
	};
	const enableInput = {
		billing_account_id: "account",
		algorithm_id: "poly.market-maker.two-sided" as const,
		action: "enable" as const,
		expected_revision: 2,
		idempotency_key: "k",
	};
	it("refuses a reused idempotency key with changed config payload before touching controls", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const input = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "configure" as const,
			expected_revision: 1,
			idempotency_key: "k-cfg",
			config: VALID_POLICY,
		};
		const execute = vi.fn().mockResolvedValueOnce([
			{
				request: {
					...input,
					config: {
						...VALID_POLICY,
						config: { ...VALID_POLICY.config, marketCapUsd: 10 },
					},
				},
				result: { revision: 2, status: "accepted" },
			},
		]);
		const res = await createAlgorithmApplyHandler("local")(
			{ execute } as never,
			input,
			context,
		);
		expect(res).toMatchObject({
			status: "conflict",
			code: "idempotency_conflict",
		});
		expect(execute).toHaveBeenCalledTimes(1);
	});
	it("handles expected_revision=0 configure and disable safely on concurrent insert race", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const handler = createAlgorithmApplyHandler("production");
		const cfgInput = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "configure" as const,
			expected_revision: 0,
			idempotency_key: "k-create",
			config: VALID_POLICY,
		};
		const okExec = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ revision: 1 }])
			.mockResolvedValueOnce([]);
		expect(
			await handler({ execute: okExec } as never, cfgInput, context),
		).toEqual({
			status: "ok",
			data: { revision: 1, status: "accepted" },
		});

		const raceExec = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([]);
		expect(
			await handler({ execute: raceExec } as never, cfgInput, context),
		).toMatchObject({ status: "conflict", code: "revision_conflict" });

		const disInput = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "disable" as const,
			expected_revision: 0,
			idempotency_key: "k-disable-0",
		};
		const disExec = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ revision: 1 }])
			.mockResolvedValueOnce([]);
		expect(
			await handler({ execute: disExec } as never, disInput, context),
		).toEqual({
			status: "ok",
			data: { revision: 1, status: "accepted" },
		});
	});
	it("preserves risk_start on subsequent configure and initializes on unconfigured row", async () => {
		const { PgDialect } = await import("drizzle-orm/pg-core");
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const dialect = new PgDialect();
		const originalRiskStart = new Date("2026-12-10T00:00:00Z");
		const params: unknown[] = [];
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{
					environment: "local",
					revision: 1,
					desired_enabled: 0,
					config: VALID_POLICY,
					risk_start: originalRiskStart,
					observed_revision: 1,
					stop_status: "STOPPED",
					observation_fresh: true,
				},
			])
			.mockImplementation(
				async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
					params.push(...dialect.sqlToQuery(q).params);
					return [];
				},
			);
		expect(
			await createAlgorithmApplyHandler("local")(
				{ execute } as never,
				{
					billing_account_id: "account",
					algorithm_id: "poly.market-maker.two-sided",
					action: "configure",
					expected_revision: 1,
					idempotency_key: "k-reset",
					config: VALID_POLICY,
					canary_start_ms: Date.parse("2026-12-14T00:00:00Z"),
				},
				context,
			),
		).toMatchObject({ status: "conflict", code: "risk_start_immutable" });

		params.length = 0;
		const executeOk = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{
					environment: "local",
					revision: 1,
					desired_enabled: 0,
					config: VALID_POLICY,
					risk_start: originalRiskStart,
					observed_revision: 1,
					stop_status: "STOPPED",
					observation_fresh: true,
				},
			])
			.mockImplementation(
				async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
					params.push(...dialect.sqlToQuery(q).params);
					return [];
				},
			);
		const updated = await createAlgorithmApplyHandler("local")(
			{ execute: executeOk } as never,
			{
				billing_account_id: "account",
				algorithm_id: "poly.market-maker.two-sided",
				action: "configure",
				expected_revision: 1,
				idempotency_key: "k-upd",
				config: VALID_POLICY,
			},
			context,
		);
		expect(updated).toEqual({
			status: "ok",
			data: { revision: 2, status: "accepted" },
		});
		expect(params).toContain(originalRiskStart.toISOString());
	});
	it("permits enable uniformly across local, candidate-a, and production without historical/stale lockouts", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		for (const environment of ["local", "candidate-a", "production"] as const) {
			for (const obsPatch of [
				{},
				{
					stop_status: "UNCONFIRMED",
					observed_revision: 1,
					observation_fresh: false,
				},
				{ stop_status: "STOPPING", observation_fresh: false },
				{ stop_status: null, observed_revision: null, observation_fresh: null },
			]) {
				const execute = vi
					.fn()
					.mockResolvedValueOnce([])
					.mockResolvedValueOnce([
						{
							environment,
							revision: 2,
							desired_enabled: 0,
							config: VALID_POLICY,
							risk_start: new Date(0),
							observed_revision: 2,
							stop_status: "STOPPED",
							observation_fresh: true,
							has_wallet_connection: true,
							...obsPatch,
						},
					])
					.mockResolvedValue([]);
				expect(
					await createAlgorithmApplyHandler(environment)(
						{ execute } as never,
						enableInput,
						context,
					),
				).toEqual({ status: "ok", data: { revision: 3, status: "accepted" } });
			}
		}
		for (const [patch, expectedCode] of [
			[{ has_wallet_connection: false }, "wallet_connection_missing"],
			[{ config: {} }, "config_invalid"],
			[
				{ stop_status: "STOPPING", observation_fresh: true },
				"stop_unconfirmed",
			],
			[{ desired_enabled: 1 }, "already_enabled"],
		] as const) {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([
					{
						environment: "production",
						revision: 2,
						desired_enabled: 0,
						config: VALID_POLICY,
						risk_start: new Date(0),
						observed_revision: 2,
						stop_status: "STOPPED",
						observation_fresh: true,
						has_wallet_connection: true,
						...patch,
					},
				]);
			expect(
				await createAlgorithmApplyHandler("production")(
					{ execute } as never,
					enableInput,
					context,
				),
			).toMatchObject({ status: "conflict", code: expectedCode });
		}
	});
});

describe("maker recovery", () => {
	it.each(["reject", "unavailable", "delayed refresh", "committed fill"])(
		"recovers the same warm quote job through %s",
		async (failure) => {
			const { startMarketMakerQuoteJob } = await import(
				"@/bootstrap/jobs/market-maker-quote.job"
			);
			const { DEFAULT_MARKET_MAKER_CONFIG } = await import(
				"@/features/algorithms/market-maker"
			);
			vi.useFakeTimers();
			try {
				const conditionId = `0x${"a".repeat(64)}`;
				const identity = {
					billingAccountId: "account",
					conditionId,
					mode: "live",
				};
				const available = {
					entryAccepted: true,
					...identity,
					status: "available",
					complete: true,
					rows: [],
					pending: [],
					orderContributions: [
						{
							clientOrderId: "coid",
							orderId: "venue",
							tokenId: "a",
							targetId: marketMakerTargetId(conditionId),
							shares: 0,
							costUsdc: 0,
							createdAtMs: Date.now(),
							unresolved: true,
						},
					],
				};
				const snapshot = vi.fn().mockResolvedValue(available);
				const fill = vi.fn();
				let release!: (value: typeof available) => void;
				const lastUpdate = Date.now() - 1500;
				if (failure === "committed fill") {
					snapshot.mockResolvedValue({
						...available,
						rows: [
							{
								target_id: marketMakerTargetId(conditionId),
								token_id: "b",
								executed_shares: 2,
								last_execution_update_ms: lastUpdate,
							},
						],
					});
				} else if (failure === "delayed refresh") {
					// Establish the baseline during adoption, then hold the first
					// independent accounting tick until the handover has started.
					snapshot.mockResolvedValueOnce(available).mockReturnValueOnce(
						new Promise<typeof available>((resolve) => {
							release = resolve;
						}),
					);
				} else if (failure === "reject")
					snapshot.mockRejectedValueOnce(new Error("transient"));
				else
					snapshot.mockResolvedValueOnce({
						...identity,
						status: "unavailable",
						reason: "read_failure",
					});
				const placeOrder = vi.fn();
				const cancelOrder = vi.fn();
				const getOrder = vi.fn(async () => ({
					found: { order_id: "venue", status: "open", filled_size_usdc: 0 },
				}));
				const log = {
					info: vi.fn(),
					debug: vi.fn(),
					warn: vi.fn(),
					error: vi.fn(),
					child: vi.fn(),
				};
				log.child.mockReturnValue(log);
				let frame!: (at: number) => void;
				const job = startMarketMakerQuoteJob({
					assignment: {
						...identity,
						assignmentId: "assignment",
						createdByUserId: "owner",
						config: DEFAULT_MARKET_MAKER_CONFIG,
						tokens: [
							{ tokenId: "a", outcome: "yes" },
							{ tokenId: "b", outcome: "no" },
						],
					},
					facts: {
						current: () => null,
						subscribe: (fn) => {
							frame = fn;
							return () => {};
						},
						stop: vi.fn(),
					},
					ledger: {
						readMakerMarketExposureSnapshot: snapshot,
						findOpenForMakerMarket: async ({
							token_id,
						}: {
							token_id: string;
						}) =>
							token_id === "a"
								? [
										{
											billing_account_id: identity.billingAccountId,
											market_id: `prediction-market:polymarket:${conditionId}`,
											target_id: marketMakerTargetId(conditionId),
											client_order_id: "coid",
											order_id: "venue",
											status: "open",
											mode: "live",
											token_id: "a",
											quote_level: "0",
											limit_price: 0.48,
											size_usdc: 2.4,
											created_at: new Date(),
										},
									]
								: [],
					} as never,
					decisionWriter: { enqueue: vi.fn() } as never,
					venue: { placeOrder, cancelOrder, getOrder } as never,
					executionMode: "live",
					implementationRevision: "build",
					plannerDigest: "digest",
					logger: log,
					onFillObserved: fill,
					adoptRestingOrders: true,
					warmEnteredAtMs: Date.now() - 2000,
				});
				if (failure === "committed fill") {
					log.info.mockImplementation((fields: { phase: string }) => {
						if (fields.phase === "admitted") void job.stop("handover");
					});
					await vi.advanceTimersByTimeAsync(0);
					await job.stop("handover");
					expect(fill).toHaveBeenCalledWith("b", lastUpdate);
					expect(cancelOrder).not.toHaveBeenCalled();
					return;
				}
				await vi.advanceTimersByTimeAsync(0);
				if (failure === "delayed refresh") {
					expect(snapshot).toHaveBeenCalledTimes(2);
					const retire = vi.fn();
					const drain = job.stop("handover").then(retire);
					await vi.advanceTimersByTimeAsync(1);
					expect(retire).not.toHaveBeenCalled();
					release({
						...available,
						orderContributions: available.orderContributions.map((row) => ({
							...row,
							shares: 2,
							costUsdc: 0.96,
						})),
					});
					await drain;
					expect(fill).toHaveBeenCalledWith("a", expect.any(Number));
					expect(fill).toHaveBeenCalledBefore(retire);
					expect(cancelOrder).not.toHaveBeenCalled();
					return;
				}
				expect(job.state()).toBe("blocked");
				for (let i = 0; i < 5; i++) {
					frame(Date.now());
					await vi.advanceTimersByTimeAsync(1);
				}
				expect(snapshot).toHaveBeenCalledTimes(1);
				expect(getOrder).not.toHaveBeenCalled();
				expect(placeOrder).not.toHaveBeenCalled();
				// Stop at admission, before the first planner decision on the empty feed.
				log.info.mockImplementation((fields: { phase: string }) => {
					if (fields.phase === "admitted") void job.stop("handover");
				});
				await vi.advanceTimersByTimeAsync(15_000);
				expect(log.info).toHaveBeenCalledWith(
					expect.objectContaining({ phase: "synchronized", orders_adopted: 1 }),
					expect.any(String),
				);
				expect(log.info).toHaveBeenCalledWith(
					expect.objectContaining({ phase: "admitted" }),
					expect.any(String),
				);
				expect(getOrder).toHaveBeenCalledWith("venue");
				expect(cancelOrder).not.toHaveBeenCalled();
				expect(placeOrder).not.toHaveBeenCalled();
				await job.stop("handover");
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("reserves unidentified order cost across markets without inventing executed losses", async () => {
		const { measureMarketMakerRisk, marketMakerRiskStop } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const held = {
			market_id: "unknown",
			token_id: "a",
			executed_shares: 0,
			executed_usdc: 0,
			unidentified_usdc: 4,
		};
		const reading = measureMarketMakerRisk({
			nightStartMs: 1,
			night: [held],
			total: [held],
			marks: [],
		});
		expect(reading).toMatchObject({
			totalLossUsd: 0,
			nightLossUsd: 0,
			openCostUsd: 4,
			unidentifiedUsd: 4,
		});
		const limits = {
			canaryStartMs: 0,
			nightLossStopUsd: 15,
			lossBudgetUsd: 50,
			maxOpenCostUsd: 20,
		};
		expect(marketMakerRiskStop(reading, limits)).toBeNull();
		expect(marketMakerRiskStop({ ...reading, nightLossUsd: 12 }, limits)).toBe(
			"open_cost_cap",
		);
		expect(marketMakerRiskStop({ ...reading, totalLossUsd: 47 }, limits)).toBe(
			"open_cost_cap",
		);
		expect(marketMakerRiskStop({ ...reading, totalLossUsd: 50 }, limits)).toBe(
			"loss_budget_spent",
		);
	});
	it("shares a blocked runtime read across retries until the driver settles", async () => {
		const { createMakerRuntimeStateStore } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		vi.useFakeTimers();
		try {
			let settle!: (rows: unknown[]) => void;
			const queued = new Promise<unknown[]>((resolve) => {
				settle = resolve;
			});
			const cancel = vi.fn();
			const begin = vi.fn(
				async (run: (client: unknown) => Promise<unknown[]>) =>
					run(
						vi
							.fn()
							.mockResolvedValueOnce([])
							.mockReturnValueOnce(Object.assign(queued, { cancel })),
					),
			);
			const store = createMakerRuntimeStateStore(
				{} as never,
				{ $client: { begin } } as never,
			);
			const key = {
				billingAccountId: "acct",
				environment: "production",
				algorithmId: "poly.market-maker.two-sided",
				controlRevision: 7,
				configHash: "config",
				plannerDigest: "planner",
			};
			for (let i = 0; i < 3; i++) {
				const timeout = expect(store.loadState(key)).rejects.toMatchObject({
					code: "57014",
				});
				await vi.advanceTimersByTimeAsync(2501);
				await timeout;
			}
			expect(begin).toHaveBeenCalledOnce();
			expect(cancel).not.toHaveBeenCalled();
			settle([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(await store.listActiveForRecovery(key)).toEqual([]);
			expect(begin).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
	it("keeps live reservations with missing ownership evidence account-blocking", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const condition = `0x${"1".repeat(64)}`;
		const report = vi.fn();
		const deps = {
			ledger: {
				listMakerRecoveryPage: vi.fn(async () => [
					{
						client_order_id: "unknown",
						status: "pending",
						order_id: null,
						attributes: { condition_id: condition },
					},
					{
						client_order_id: "known",
						status: "open",
						order_id: "venue",
						attributes: { condition_id: condition },
					},
				]),
			} as never,
			billingAccountId: "account",
			excludeConditionIds: new Set([condition]),
			cancel: vi.fn(),
			read: vi.fn(),
			report,
		};
		expect(await recoverMakerOrders({ ...deps, mode: "live" })).toBe(false);
		expect(report).toHaveBeenCalledWith({
			phase: "missing_order_id",
			client_order_id: "unknown",
			status: "pending",
			authorization_denied: false,
		});
		expect(deps.cancel).not.toHaveBeenCalled();
		report.mockClear();
		expect(await recoverMakerOrders({ ...deps, mode: "paper" })).toBe(true);
		expect(report).not.toHaveBeenCalled();
	});
	it("requires an exact terminal venue read and leaves unknown identities unconfirmed", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const updateStatus = vi.fn();
		const listMakerRecoveryPage = vi.fn().mockResolvedValue([
			{ client_order_id: "a", order_id: "venue-a" },
			{ client_order_id: "b", order_id: null },
		]);
		const cancel = vi.fn().mockResolvedValue(undefined);
		const read = vi.fn().mockResolvedValue({
			found: { order_id: "venue-a", status: "canceled", filled_size_usdc: 0 },
		});
		const ok = await recoverMakerOrders({
			ledger: { listMakerRecoveryPage, updateStatus } as never,
			billingAccountId: "account",
			mode: "live",
			report: vi.fn(),
			cancel,
			read,
		});
		expect(ok).toBe(false);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(updateStatus).toHaveBeenCalledTimes(1);
	});
	it("cancels known maker orders before a backlog of unidentified submissions", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const unknown = Array.from({ length: 150 }, (_, i) => ({
			client_order_id: `a${String(i).padStart(3, "0")}`,
			order_id: null,
		}));
		const known = { client_order_id: "z-known", order_id: "venue-known" };
		const listMakerRecoveryPage = vi.fn(
			async (opts: { after?: string; afterHasOrderId?: boolean }) => {
				const rows = [...unknown, known].sort(
					(a, b) =>
						Number(!a.order_id) - Number(!b.order_id) ||
						a.client_order_id.localeCompare(b.client_order_id),
				);
				const after = opts.after;
				const filtered =
					after === undefined
						? rows
						: rows.filter(
								(row) =>
									Number(!row.order_id) > Number(!opts.afterHasOrderId) ||
									(Boolean(row.order_id) === opts.afterHasOrderId &&
										row.client_order_id > after),
							);
				return filtered.slice(0, 100);
			},
		);
		const cancel = vi.fn(async () => ({ status: "unconfirmed" as const }));
		const scan = { complete: true };
		const args = {
			scan,
			ledger: { listMakerRecoveryPage, updateStatus: vi.fn() } as never,
			billingAccountId: "account",
			mode: "live" as const,
			report: vi.fn(),
			cancel,
			read: vi.fn(async (id: string) => ({
				found: { order_id: id, status: "filled" as const, filled_size_usdc: 1 },
			})) as never,
		};
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(cancel).toHaveBeenCalledWith("venue-known");
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(listMakerRecoveryPage).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ afterHasOrderId: false }),
		);
	});
	it("does not confirm when a late venue ID moves behind the priority cursor", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const late = { client_order_id: "a", order_id: null as string | null };
		const known = Array.from({ length: 100 }, (_, i) => ({
			client_order_id: `m${String(i).padStart(3, "0")}`,
			order_id: `venue-${i}` as string | null,
		}));
		const rows = [late, ...known];
		const listMakerRecoveryPage = vi.fn(
			async (opts: {
				after?: string;
				afterHasOrderId?: boolean;
				proof?: boolean;
			}) => {
				const sorted = [...rows].sort((a, b) =>
					opts.proof
						? a.client_order_id.localeCompare(b.client_order_id)
						: Number(!a.order_id) - Number(!b.order_id) ||
							a.client_order_id.localeCompare(b.client_order_id),
				);
				const after = opts.after;
				return sorted
					.filter(
						(row) =>
							after === undefined ||
							(opts.proof
								? row.client_order_id > after
								: Number(!row.order_id) > Number(!opts.afterHasOrderId) ||
									(Boolean(row.order_id) === opts.afterHasOrderId &&
										row.client_order_id > after)),
					)
					.slice(0, 100);
			},
		);
		const scan = { complete: true };
		const cancel = vi.fn(async () => ({ status: "unconfirmed" as const }));
		const args = {
			scan,
			ledger: { listMakerRecoveryPage, updateStatus: vi.fn() } as never,
			billingAccountId: "account",
			mode: "live" as const,
			report: vi.fn(),
			cancel,
			read: vi.fn(async (id: string) =>
				id === "late-venue"
					? { status: "not_found" as const }
					: {
							found: {
								order_id: id,
								status: "filled" as const,
								filled_size_usdc: 1,
							},
						},
			) as never,
		};
		expect(await recoverMakerOrders(args)).toBe(false);
		late.order_id = "late-venue";
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(cancel).toHaveBeenCalledWith("late-venue");
	});
	it("bounds recovery concurrency and advances through full pages", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const rows = Array.from({ length: 100 }, (_, i) => ({
			client_order_id: `${i}`.padStart(3, "0"),
			order_id: `order-${i}`,
		}));
		const listMakerRecoveryPage = vi
			.fn()
			.mockResolvedValueOnce(rows)
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([]);
		let active = 0,
			maximum = 0;
		const cancel = vi.fn(async () => {
			active++;
			maximum = Math.max(maximum, active);
			await Promise.resolve();
			active--;
			return { status: "unconfirmed" as const };
		});
		const scan = { complete: true };
		const args = {
			scan,
			ledger: { listMakerRecoveryPage, updateStatus: vi.fn() } as never,
			billingAccountId: "account",
			mode: "live",
			report: vi.fn(),
			cancel,
			read: vi.fn(async (id: string) => ({
				found: { order_id: id, status: "filled" as const, filled_size_usdc: 1 },
			})) as never,
		} as const;
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(listMakerRecoveryPage).toHaveBeenCalledTimes(1);
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(await recoverMakerOrders(args)).toBe(true);
		expect(maximum).toBeLessThanOrEqual(4);
		expect(listMakerRecoveryPage).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ after: "099", afterHasOrderId: true }),
		);
	});
	it("persists an exact cancel acknowledgment and never invents fill evidence", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const recordMakerCancelAck = vi.fn();
		const updateStatus = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi.fn(async () => [
				{ client_order_id: "client", order_id: "venue" },
			]),
			recordMakerCancelAck,
			updateStatus,
		} as never;
		const args = {
			ledger,
			billingAccountId: "acct",
			mode: "live" as const,
			report: vi.fn(),
			cancel: vi.fn(async () => ({ status: "canceled" as const })),
			read: vi.fn(async () => ({ status: "not_found" as const })),
		};
		expect(await recoverMakerOrders(args)).toBe(true);
		expect(recordMakerCancelAck).toHaveBeenCalledWith(
			expect.objectContaining({
				billingAccountId: "acct",
				mode: "live",
				clientOrderId: "client",
				orderId: "venue",
			}),
		);
		expect(updateStatus).not.toHaveBeenCalled();
	});
	it("uses only an exact persisted acknowledgment after restart", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const ack = {
			source: "venue_cancel_ack",
			billing_account_id: "acct",
			mode: "live",
			order_id: "venue",
			observed_at: new Date().toISOString(),
		};
		const row = {
			client_order_id: "client",
			order_id: "venue",
			attributes: { maker_cancel_ack: ack },
		};
		const ledger = {
			listMakerRecoveryPage: vi.fn(async () => [row]),
			updateStatus: vi.fn(),
		} as never;
		const cancel = vi.fn(async () => ({ status: "not_found" as const }));
		const args = {
			ledger,
			billingAccountId: "acct",
			mode: "live" as const,
			report: vi.fn(),
			cancel,
			read: vi.fn(async () => ({ status: "not_found" as const })),
		};
		expect(await recoverMakerOrders(args)).toBe(true);
		expect(cancel).not.toHaveBeenCalled();
		ack.order_id = "other";
		expect(await recoverMakerOrders(args)).toBe(false);
		expect(cancel).toHaveBeenCalledOnce();
	});
	it("rejects a venue read for a different order even after a cancel acknowledgment", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const updateStatus = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi.fn(async () => [
				{ client_order_id: "client", order_id: "venue" },
			]),
			recordMakerCancelAck: vi.fn(),
			updateStatus,
		} as never;
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({ status: "canceled" as const })),
				read: vi.fn(async () => ({
					found: { order_id: "other", status: "canceled", filled_size_usdc: 0 },
				})) as never,
			}),
		).toBe(false);
		expect(updateStatus).not.toHaveBeenCalled();
	});
	it("keeps failure unconfirmed when cancellation or venue read fails", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const listMakerRecoveryPage = vi
			.fn()
			.mockResolvedValue([{ client_order_id: "a", order_id: "venue-a" }]);
		const ledger = { listMakerRecoveryPage, updateStatus: vi.fn() } as never;
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "account",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn().mockRejectedValue(new Error("down")),
				read: vi.fn(),
			}),
		).toBe(false);
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "account",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(),
				read: vi.fn().mockRejectedValue(new Error("down")),
			}),
		).toBe(false);
	});
	it("persists final_order_observation on canceled terminal reads", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const updateStatus = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi
				.fn()
				.mockResolvedValue([
					{ client_order_id: "c1", order_id: "venue-c1", mode: "live" },
				]),
			recordMakerCancelAck: vi.fn(),
			updateStatus,
		} as never;
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({ status: "canceled" as const })),
				read: vi.fn(async () => ({
					found: {
						order_id: "venue-c1",
						status: "canceled" as const,
						filled_size_usdc: 0,
						attributes: { sizeMatched: "0" },
					},
				})) as never,
			}),
		).toBe(true);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "venue-c1",
				status: "canceled",
				final_order_observation: expect.objectContaining({
					source: "venue_get_order",
					order_id: "venue-c1",
					status: "canceled",
					filled_size_usdc: 0,
					fill_evidence: "explicit_zero_size_matched",
				}),
			}),
		);
	});
	it("resolves an authenticated terminal quantity after absence and matching trade history", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const cond = `0x${"a".repeat(64)}`;
		const updateStatus = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi.fn().mockResolvedValue([
				{
					client_order_id: "c2",
					order_id: "venue-c2",
					mode: "live",
					created_at: new Date("2026-12-14T00:00:00Z"),
					updated_at: new Date("2026-12-14T00:00:00Z"),
					attributes: {
						condition_id: cond,
						token_id: "token",
						limit_price: 0.7,
					},
				},
			]),
			updateStatus,
		} as never;
		const pendingErr = Object.assign(new Error("has no associated trades"), {
			name: "FillAccountingPendingError",
			code: "fill_accounting_pending",
			orderId: "venue-c2",
			matchedShares: 5,
			venueStatus: "filled",
			limitPrice: 0.7,
		});
		const readTrades = vi.fn().mockResolvedValue({
			orderId: "venue-c2",
			filledShares: 5,
			filledUsdc: 3.5,
			fillPrice: 0.7,
			tradeIds: ["t1"],
		});
		const recover = (error: Error) =>
			recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({
					status: "not_canceled" as const,
					reason: "already matched",
				})),
				read: vi.fn().mockRejectedValue(error),
				listOpenOrders: vi.fn(async () => []),
				readTrades,
			});
		expect(
			await recover(
				Object.assign(new Error(), { ...pendingErr, venueStatus: undefined }),
			),
		).toBe(false);
		expect(updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "partial",
			total_shares: 5,
			filled_size_usdc: 3.5,
			fill_accounting_pending: { matchedShares: 5 },
		});
		updateStatus.mockClear();
		expect(await recover(pendingErr)).toBe(true);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				client_order_id: "c2",
				order_id: "venue-c2",
				status: "filled",
				filled_size_usdc: 3.5,
				fill_price: 0.7,
				total_shares: 5,
				realized_fill_source: "clob_associated_trades",
			}),
		);

		updateStatus.mockClear();
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({
					status: "not_canceled" as const,
					reason: "already matched",
				})),
				read: vi.fn().mockRejectedValue(pendingErr),
				listOpenOrders: vi.fn(async () => []),
				readTrades: vi.fn().mockResolvedValue({
					orderId: "venue-c2",
					filledShares: 0,
					filledUsdc: 0,
					fillPrice: null,
					tradeIds: [],
				}),
			}),
		).toBe(false);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				fill_accounting_pending: expect.objectContaining({ matchedShares: 5 }),
			}),
		);
		expect(
			updateStatus.mock.calls.some(
				([update]) => update.filled_size_usdc !== undefined,
			),
		).toBe(false);
	});
	it("resolves not_found orders using tradeHistoryZeroObservation only when not open", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const cond = `0x${"b".repeat(64)}`;
		const updateStatus = vi.fn();
		const row = {
			client_order_id: "c3",
			order_id: "venue-c3",
			mode: "live",
			created_at: new Date("2026-12-14T00:00:00Z"),
			updated_at: new Date("2026-12-14T00:00:00Z"),
			attributes: { condition_id: cond },
		};
		const listMakerRecoveryPage = vi.fn().mockResolvedValue([row]);
		const ledger = {
			listMakerRecoveryPage,
			recordMakerCancelAck: vi.fn(),
			updateStatus,
		} as never;
		const clock = () => new Date("2026-12-14T00:01:00Z");

		const readTrades = vi.fn().mockResolvedValue({
			orderId: "venue-c3",
			filledShares: 0,
			filledUsdc: 0,
			fillPrice: null,
			tradeIds: [],
		});
		expect(
			await recoverMakerOrders({
				ledger,
				clock,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({ status: "canceled" as const })),
				read: vi.fn(async () => ({ status: "not_found" as const })),
				listOpenOrders: vi.fn(async () => [{ orderId: "venue-c3" }]),
				readTrades,
			}),
		).toBe(false);
		expect(updateStatus).not.toHaveBeenCalled();

		listMakerRecoveryPage.mockResolvedValue([
			{
				...row,
				attributes: {
					...row.attributes,
					maker_cancel_ack: {
						source: "venue_cancel_ack",
						billing_account_id: "acct",
						mode: "live",
						order_id: "venue-c3",
						observed_at: "2026-12-14T00:00:00Z",
					},
				},
			},
		]);

		expect(
			await recoverMakerOrders({
				ledger,
				clock,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({ status: "canceled" as const })),
				read: vi.fn(async () => ({ status: "not_found" as const })),
				listOpenOrders: vi.fn(async () => []),
				readTrades,
			}),
		).toBe(true);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "venue-c3",
				status: "canceled",
				filled_size_usdc: 0,
				final_order_observation: expect.objectContaining({
					source: "venue_trade_history",
					fill_evidence: "clob_order_trades_zero",
				}),
			}),
		);
	});
});

describe("leader maker control runtime", () => {
	it("acknowledges and refreshes an admitted On revision, then observes Off", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 2,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const observations: { observedRevision: number; stopStatus: string }[] = [];
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [{ ...row }]),
				setObservation: vi.fn(async (_key, value) => {
					observations.push(value);
				}),
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => ({}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(
				observations.filter((o) => o.stopStatus === "ENABLED"),
			).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(5000);
			expect(
				observations.filter((o) => o.stopStatus === "ENABLED"),
			).toHaveLength(2);
			row.desiredEnabled = false;
			row.revision = 3;
			row.updatedAt = new Date();
			await vi.advanceTimersByTimeAsync(6000);
			expect(
				observations.filter((o) => o.stopStatus === "ENABLED"),
			).toHaveLength(2);
			expect(observations).toContainEqual(
				expect.objectContaining({ observedRevision: 3, stopStatus: "STOPPED" }),
			);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it("retries a failed enabled observation and stops heartbeats on leader loss", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		let leader = true;
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 2,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const setObservation = vi
			.fn()
			.mockRejectedValueOnce(new Error("unavailable"))
			.mockResolvedValue(undefined);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => leader,
			emit: vi.fn(),
			store: { listMakerControls: vi.fn(async () => [row]), setObservation },
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => ({}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(1000);
			expect(setObservation).toHaveBeenCalledTimes(2);
			leader = false;
			await vi.advanceTimersByTimeAsync(6000);
			expect(setObservation).toHaveBeenCalledTimes(2);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it("logs a bounded read failure class without error details", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const emit = vi.fn();
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit,
			store: {
				listMakerControls: vi
					.fn()
					.mockRejectedValue({ code: "57014", message: "secret SQL" }),
				setObservation: vi.fn(),
			},
			ledger: {} as never,
			executor: vi.fn(),
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(emit).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "read_failed",
					error_class: "cancelled",
					elapsed_ms: expect.any(Number),
				}),
				expect.any(String),
			);
			expect(JSON.stringify(emit.mock.calls)).not.toContain("secret SQL");
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it("acknowledges a newer Off revision while prior recovery is blocked", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 2,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const setObservation = vi.fn(async () => {});
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [{ ...row }]),
				setObservation,
			},
			ledger: {
				listMakerRecoveryPage: vi.fn(async () => {
					await gate;
					return [{ client_order_id: "unknown", order_id: null }];
				}),
			} as never,
			executor: async () => ({}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			row.revision = 3;
			row.updatedAt = new Date();
			await vi.advanceTimersByTimeAsync(1000);
			expect(
				setObservation.mock.calls.some(
					([, value]) =>
						value.observedRevision === 3 && value.stopStatus === "STOPPING",
				),
			).toBe(true);
			await vi.advanceTimersByTimeAsync(61_000);
			expect(
				setObservation.mock.calls.some(
					([, value]) =>
						value.observedRevision === 3 && value.stopStatus === "UNCONFIRMED",
				),
			).toBe(true);
			expect(
				setObservation.mock.calls.some(
					([, value]) =>
						value.observedRevision === 3 && value.stopStatus === "STOPPED",
				),
			).toBe(false);
		} finally {
			release();
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it.each(["known", "unknown", "leader", "revision"] as const)(
		"gates enabled startup on prior-session recovery: %s",
		async (scenario) => {
			vi.useFakeTimers();
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const row = {
				billingAccountId: "acct",
				environment: "candidate-a",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				revision: 1,
				config: VALID_POLICY,
				riskStart: new Date(0),
				updatedAt: new Date(),
			};
			let leader = true;
			let release!: () => void;
			const scanGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let orderId: string | null = scenario === "unknown" ? null : "old-order";
			const resting = new Set(["old-order"]);
			const executor = {
				placeIntent: vi.fn(async (_i: unknown, fence: () => boolean) => {
					if (!fence()) throw new Error("fenced");
					return {};
				}),
				cancelOrderWithOutcome: vi.fn(async (id: string) => {
					resting.delete(id);
					return { status: "unconfirmed" as const };
				}),
				getOrder: vi.fn(async (id: string) => ({
					found: {
						order_id: id,
						status: "canceled" as const,
						filled_size_usdc: 0,
					},
				})),
			};
			const boot = vi.fn(async () => {
				expect(resting.size).toBe(0);
				return async () => {};
			});
			const runtime = startMakerControlRuntime({
				environment: "candidate-a",
				leaderEpoch: 2,
				buildSha: "sha",
				current: () => leader,
				emit: vi.fn(),
				store: {
					listMakerControls: vi.fn(async () => [{ ...row }]),
					setObservation: vi.fn(),
				},
				ledger: {
					listMakerRecoveryPage: vi.fn(async () => {
						await scanGate;
						return [{ client_order_id: "old-session", order_id: orderId }];
					}),
					updateStatus: vi.fn(),
				} as never,
				executor: async () => executor as never,
			});
			runtime.setBoot(boot);
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(boot).not.toHaveBeenCalled();
				await expect(
					runtime.place("acct", executor as never, {} as never),
				).rejects.toThrow("fenced");
				if (scenario === "leader") leader = false;
				if (scenario === "revision") {
					row.desiredEnabled = false;
					row.revision = 2;
					await vi.advanceTimersByTimeAsync(1000);
				}
				release();
				await vi.advanceTimersByTimeAsync(0);
				if (scenario === "known") {
					expect(boot).toHaveBeenCalledOnce();
					await runtime.place("acct", executor as never, {} as never);
				} else {
					expect(boot).not.toHaveBeenCalled();
					if (scenario === "unknown") {
						await vi.advanceTimersByTimeAsync(2000);
						expect(boot).not.toHaveBeenCalled();
						orderId = "old-order";
						await vi.advanceTimersByTimeAsync(1000);
						expect(boot).toHaveBeenCalledOnce();
					}
				}
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		},
	);

	it("fences an in-flight authorization after Off and does not confirm until it settles", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const observations: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const sent = vi.fn();
		const executor = {
			placeIntent: vi.fn(async (_intent: unknown, fence: () => boolean) => {
				await gate;
				if (!fence()) throw new Error("fenced");
				sent();
				return {};
			}),
			cancelOrderWithOutcome: vi.fn(),
			getOrder: vi.fn(),
		};
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [{ ...row }]),
				setObservation: vi.fn(async (_key, value) => {
					observations.push(value.stopStatus);
				}),
			},
			ledger: {
				listMakerRecoveryPage: vi.fn(async () => []),
				updateStatus: vi.fn(),
			} as never,
			executor: async () => executor as never,
		});
		await vi.advanceTimersByTimeAsync(0);
		const placement = runtime.place("acct", executor as never, {} as never);
		row.desiredEnabled = false;
		row.revision = 2;
		await vi.advanceTimersByTimeAsync(1000);
		expect(observations).not.toContain("STOPPED");
		const rejected = expect(placement).rejects.toThrow("fenced");
		release();
		await rejected;
		await vi.advanceTimersByTimeAsync(1000);
		expect(sent).not.toHaveBeenCalled();
		expect(observations).toContain("STOPPED");
		await runtime.stop();
		vi.useRealTimers();
	});

	it("does not confirm a late submission until its venue identity is recovered and terminal", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 2,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		let orderId: string | null = null;
		const observations: string[] = [];
		const executor = {
			placeIntent: vi.fn(),
			cancelOrderWithOutcome: vi.fn(async () => ({
				status: "unconfirmed" as const,
			})),
			getOrder: vi.fn(async () => ({
				found: {
					order_id: "venue-id",
					status: "canceled",
					filled_size_usdc: 0,
				},
			})),
		};
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [row]),
				setObservation: vi.fn(async (_key, value) => {
					observations.push(value.stopStatus);
				}),
			},
			ledger: {
				listMakerRecoveryPage: vi.fn(async (opts: { mode: string }) =>
					opts.mode === "live"
						? [{ client_order_id: "late", order_id: orderId }]
						: [],
				),
				updateStatus: vi.fn(),
			} as never,
			executor: async () => executor as never,
		});
		await vi.advanceTimersByTimeAsync(1000);
		expect(observations).not.toContain("STOPPED");
		expect(executor.cancelOrderWithOutcome).not.toHaveBeenCalled();
		orderId = "venue-id";
		await vi.advanceTimersByTimeAsync(1000);
		expect(executor.cancelOrderWithOutcome).toHaveBeenCalledWith("venue-id");
		expect(executor.getOrder).toHaveBeenCalledWith("venue-id");
		expect(observations).toContain("STOPPED");
		await runtime.stop();
		vi.useRealTimers();
	});

	it("writes STOPPED observation once per confirmed revision and emits zero idle 5s DB heartbeats (bug.5147)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		let desiredEnabled = false;
		let revision = 1;
		const observations: Array<{ revision: number; status: string }> = [];
		const listMakerControls = vi.fn(async () => [
			{
				billingAccountId: "acct",
				environment: "production",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled,
				revision,
				config: VALID_POLICY,
				riskStart: new Date(0),
				updatedAt: new Date(),
			},
		]);
		const listMakerRecoveryPage = vi.fn(async () => []);
		const setObservation = vi.fn(
			async (
				_key: unknown,
				obs: { observedRevision: number; stopStatus: string },
			) => {
				observations.push({
					revision: obs.observedRevision,
					status: obs.stopStatus,
				});
			},
		);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: { listMakerControls, setObservation },
			ledger: { listMakerRecoveryPage } as never,
			executor: async () =>
				({
					cancelOrderWithOutcome: vi.fn(),
					getOrder: vi.fn(),
				}) as never,
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(observations.at(-1)).toEqual({ revision: 1, status: "STOPPED" });
		const writesAtRev1 = setObservation.mock.calls.length;
		const scansAtRev1 = listMakerRecoveryPage.mock.calls.length;

		await vi.advanceTimersByTimeAsync(20_000);
		expect(setObservation).toHaveBeenCalledTimes(writesAtRev1);
		expect(listMakerRecoveryPage).toHaveBeenCalledTimes(scansAtRev1);

		revision = 2;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(observations.at(-1)).toEqual({ revision: 2, status: "STOPPED" });
		const writesAtRev2 = setObservation.mock.calls.length;
		const scansAtRev2 = listMakerRecoveryPage.mock.calls.length;
		await vi.advanceTimersByTimeAsync(15_000);
		expect(setObservation).toHaveBeenCalledTimes(writesAtRev2);
		expect(listMakerRecoveryPage).toHaveBeenCalledTimes(scansAtRev2);
		desiredEnabled = false;
		await runtime.stop();
		vi.useRealTimers();
	});

	it("expires a hung control read and never overlaps it", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const listMakerControls = vi
			.fn()
			.mockResolvedValueOnce([row])
			.mockImplementation(() => new Promise(() => {}));
		const sent = vi.fn();
		const executor = {
			placeIntent: vi.fn(async (_i: unknown, fence: () => boolean) => {
				if (!fence()) throw new Error("fenced");
				sent();
				return {};
			}),
			cancelOrderWithOutcome: vi.fn(),
			getOrder: vi.fn(),
		};
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: { listMakerControls, setObservation: vi.fn() },
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => executor as never,
		});
		await vi.advanceTimersByTimeAsync(0);
		await runtime.place("acct", executor as never, {} as never);
		await vi.advanceTimersByTimeAsync(6000);
		await expect(
			runtime.place("acct", executor as never, {} as never),
		).rejects.toThrow("fenced");
		expect(sent).toHaveBeenCalledTimes(1);
		expect(listMakerControls).toHaveBeenCalledTimes(2);
		await runtime.stop();
		vi.useRealTimers();
	});

	it("fences an already-authorizing placement immediately on leadership loss", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		let leader = true;
		let release!: () => void;
		const authorization = new Promise<void>((resolve) => {
			release = resolve;
		});
		const sent = vi.fn();
		const executor = {
			placeIntent: vi.fn(async (_i: unknown, fence: () => boolean) => {
				await authorization;
				if (!fence()) throw new Error("fenced");
				sent();
				return {};
			}),
			cancelOrderWithOutcome: vi.fn(),
			getOrder: vi.fn(),
		};
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => leader,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [row]),
				setObservation: vi.fn(),
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => executor as never,
		});
		await vi.advanceTimersByTimeAsync(0);
		const placement = runtime.place("acct", executor as never, {} as never);
		const rejected = expect(placement).rejects.toThrow("fenced");
		leader = false;
		release();
		await rejected;
		expect(sent).not.toHaveBeenCalled();
		await runtime.stop();
		vi.useRealTimers();
	});

	it("starts Off after restart, and leadership loss fences later dispatch and observation", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 4,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		let leader = true;
		let finishRead!: (value: never[]) => void;
		const pending = new Promise<never[]>((resolve) => {
			finishRead = resolve;
		});
		const setObservation = vi.fn();
		const listMakerControls = vi
			.fn()
			.mockResolvedValueOnce([row])
			.mockReturnValueOnce(pending);
		const boot = vi.fn();
		const executor = {
			placeIntent: vi.fn(async (_i: unknown, fence: () => boolean) => {
				if (!fence()) throw new Error("fenced");
				return {};
			}),
			cancelOrderWithOutcome: vi.fn(),
			getOrder: vi.fn(),
		};
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => leader,
			emit: vi.fn(),
			store: { listMakerControls, setObservation },
			ledger: {
				listMakerRecoveryPage: vi.fn(async () => [
					{ client_order_id: "unknown", order_id: null },
				]),
				updateStatus: vi.fn(),
			} as never,
			executor: async () => executor as never,
		});
		runtime.setBoot(boot);
		await vi.advanceTimersByTimeAsync(1000);
		expect(boot).not.toHaveBeenCalled();
		await expect(
			runtime.place("acct", executor as never, {} as never),
		).rejects.toThrow("fenced");
		const count = setObservation.mock.calls.length;
		leader = false;
		finishRead([]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(setObservation).toHaveBeenCalledTimes(count);
		expect(boot).not.toHaveBeenCalled();
		await runtime.stop();
		vi.useRealTimers();
	});
	it("keeps observers running across Off/On/Off and only restarts on policy change", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 1,
			config: { ...VALID_POLICY, maxMarkets: 2 },
			riskStart: new Date(1000),
			updatedAt: new Date(),
		};
		const events: string[] = [];
		const executor = {
			placeIntent: vi.fn(async (_i: unknown, fence: () => boolean) => {
				if (!fence()) throw new Error("fenced");
				return { ok: true };
			}),
			cancelOrderWithOutcome: vi.fn(),
			getOrder: vi.fn(),
		};
		const runtime = startMakerControlRuntime({
			environment: "candidate-a",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [{ ...row }]),
				setObservation: vi.fn(async () => {}),
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => executor as never,
		});
		runtime.setObserver(async (control) => {
			events.push(`boot:r${control.revision}`);
			return {
				enable: async () => {
					events.push(`enable:r${control.revision}`);
				},
				disable: async () => {
					events.push(`disable:r${control.revision}`);
				},
				stop: async () => {
					events.push(`stop:r${control.revision}`);
				},
			};
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(events).toEqual(["boot:r1"]);
			expect(runtime.capture("acct")).toBeNull();

			row.desiredEnabled = true;
			row.revision = 2;
			await vi.advanceTimersByTimeAsync(1000);
			expect(events).toEqual(["boot:r1", "enable:r1"]);
			const captured = runtime.capture("acct");
			expect(captured?.()).toBe(true);
			await expect(
				runtime.place("acct", executor as never, {} as never, () => false),
			).rejects.toThrow("fenced");
			await expect(
				runtime.place("acct", executor as never, {} as never, () => true),
			).resolves.toEqual({ ok: true });

			row.desiredEnabled = false;
			row.revision = 3;
			await vi.advanceTimersByTimeAsync(1000);
			expect(events).toEqual(["boot:r1", "enable:r1", "disable:r1"]);
			expect(captured?.()).toBe(false);

			row.revision = 4;
			row.config = { ...VALID_POLICY, maxMarkets: 3 };
			await vi.advanceTimersByTimeAsync(1000);
			expect(events).toEqual([
				"boot:r1",
				"enable:r1",
				"disable:r1",
				"stop:r1",
				"boot:r4",
			]);
		} finally {
			await runtime.stop();
			expect(events.at(-1)).toBe("stop:r4");
			vi.useRealTimers();
		}
	});
	it("resolves and validates entry config defaults from account control policy", async () => {
		const { resolveMarketMakerEntryConfig } = await import(
			"@/bootstrap/jobs/market-maker-quote.job"
		);
		const baseConfig = {
			pairSum: 0.98,
			levels: 1 as const,
			sizeShares: 5,
			maxSpreadCents: 6,
			inventoryCapShares: 20,
			marketCapUsd: 20,
			realizedLegCap: false,
		};
		const resolved = resolveMarketMakerEntryConfig(
			baseConfig,
			{ kind: "ranked_universe", liveSlots: 12, paperSlots: 0 },
			20,
			"live",
		);
		expect(resolved).toMatchObject({
			observationSlots: 20,
			lookaheadMs: 14_400_000,
			firstEntryWindowMs: 30_000,
		});
		expect(
			resolveMarketMakerEntryConfig(
				{ ...baseConfig, observationSlots: 21 },
				{ kind: "ranked_universe", liveSlots: 12, paperSlots: 0 },
				20,
				"live",
			),
		).toBeNull();
		expect(
			resolveMarketMakerEntryConfig(
				{ ...baseConfig, observationSlots: 21 },
				{ kind: "ranked_universe", liveSlots: 12, paperSlots: 0 },
				20,
				"paper",
			),
		).toMatchObject({ observationSlots: 21 });
	});

	it("backs off listMakerRecoveryPage after 3 stalled scans instead of spinning every 1s (story.5041)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct-backoff",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const listMakerRecoveryPage = vi.fn(async () => [
			{ client_order_id: "coid-stalled", order_id: null },
		]);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [row]),
				setObservation: vi.fn(async () => {}),
			},
			ledger: { listMakerRecoveryPage } as never,
			executor: async () =>
				({
					cancelOrderWithOutcome: vi.fn(),
					getOrder: vi.fn(),
				}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(15_000);
			// 2 modes ("live", "paper") per recovery scan; 3 quick scans + backoff
			// stays well under 15 scans * 2 = 30 calls.
			expect(listMakerRecoveryPage.mock.calls.length).toBeLessThanOrEqual(12);
			expect(listMakerRecoveryPage.mock.calls.length).toBeGreaterThanOrEqual(6);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});

	it("scans both live and paper fail-closed when resolveVenue fails on enabled startup", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const scannedModes: string[] = [];
		const boot = vi.fn(async () => async () => {});
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			resolveVenue: async () => {
				throw new Error("transient_pool_error");
			},
			store: {
				listMakerControls: vi.fn(async () => [
					{
						billingAccountId: "acct-resolve-fail",
						environment: "production",
						algorithmId: "poly.market-maker.two-sided",
						desiredEnabled: true,
						revision: 1,
						config: VALID_POLICY,
						riskStart: new Date(0),
						updatedAt: new Date(),
					},
				]),
				setObservation: vi.fn(async () => {}),
			},
			ledger: {
				listMakerRecoveryPage: vi.fn(async (opts: { mode: string }) => {
					scannedModes.push(opts.mode);
					return [];
				}),
			} as never,
			executor: async () =>
				({
					cancelOrderWithOutcome: vi.fn(),
					getOrder: vi.fn(),
				}) as never,
		});
		runtime.setBoot(boot);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(scannedModes).toEqual(["live", "paper"]);
			expect(boot).toHaveBeenCalledOnce();
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
});

describe("maker non-execution proof", () => {
	it.each(["authorize", "fence", "network", "label"] as const)(
		"preserves uncertainty except for a typed pre-dispatch refusal: %s",
		async (kind) => {
			vi.useFakeTimers();
			const { startQuoteSession } = await import(
				"@/features/trading/quote-session"
			);
			const error = Object.assign(new Error("request failed"), {
				name: kind === "network" ? "Error" : "PolyTradeExecutorError",
				code: kind === "label" ? "transport_error" : "not_authorized",
				reason: kind === "fence" ? "dispatch_fence" : "cap_exceeded_per_order",
			});
			const markError = vi.fn();
			const logger = {
				child: () => logger,
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				debug: vi.fn(),
			};
			const session = startQuoteSession({
				sessionId: "new-session",
				tenant: { billing_account_id: "acct", created_by_user_id: "user" },
				targetId: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f",
				marketId: "prediction-market:polymarket:condition",
				conditionId: "condition",
				tokenIds: ["token"],
				executionMode: "live",
				ledger: {
					forTenant: () => ({
						findOpenForMarket: async () => [],
						insertPending: async () => "live",
						recordDecision: vi.fn(),
						marketExposure: async () => [],
					}),
					insertQuotePending: async () => {},
					markError,
				} as never,
				decisionWriter: { write: async () => {} },
				venue: {
					placeOrder: async () => {
						throw error;
					},
					cancelOrder: vi.fn(),
					getOrder: vi.fn(),
				},
				decide: async () => ({
					status: "ready",
					reason: "quoted",
					quoting: true,
					signature: "first",
					cancellations: [],
					orders: [
						{
							tokenId: "token",
							level: 0,
							outcome: "yes",
							limitPrice: 0.5,
							shares: 5,
							sizeUsdc: 2.5,
						},
					],
					lineage: {
						algorithm_id: "poly.market-maker.two-sided",
						algorithm_version_id: "version",
						config_hash: "config",
						input_snapshot_id: "snapshot",
						assignment_id: "assignment",
						correlation_id: "correlation",
					},
					inputSnapshot: {
						input_snapshot_id: "snapshot",
						algorithm_id: "poly.market-maker.two-sided",
						input_contract_version: "v1",
						canonical_input: {},
						quality: {},
					},
					record: {},
				}),
				now: () => 1_000,
				logger,
			});
			try {
				await session.idle();
				expect(markError).toHaveBeenCalledOnce();
				const saved = markError.mock.calls[0]?.[0];
				if (kind === "authorize" || kind === "fence") {
					expect(saved.non_execution_proof).toEqual({
						source:
							kind === "fence"
								? "pre_dispatch_retirement"
								: "executor_authorize_denied",
						reason: error.reason,
						observed_at: new Date(1_000).toISOString(),
					});
				} else expect(saved).not.toHaveProperty("non_execution_proof");
			} finally {
				await session.stop();
				vi.useRealTimers();
			}
		},
	);
});

describe("maker observation availability", () => {
	it("reads copy targets directly without getCopySetupForAccount while preserving enablement", async () => {
		const { algorithmInventoryHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{
					id: "target",
					target_wallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
					mirror_filter_percentile: 75,
					mirror_max_usdc_per_trade: "5.00",
					sizing_policy_kind: "auto",
					min_entry_price: null,
					mirror_capital_budget_usdc: null,
					mirror_activated_at: new Date("2026-12-14T00:00:00Z"),
					disabled_at: null,
				},
			]);
		const result = await algorithmInventoryHandler(
			{
				implementationRevision: "rev-1",
				resolveEffectiveKind: () => "min_bet",
			},
			"candidate-a",
		)({ execute } as never, {}, "acct");
		expect(result.algorithms).toEqual([
			expect.objectContaining({
				assignmentId: "copy:target",
				algorithmId: "poly.copy-mirror.min-bet",
				desiredEnabled: true,
				observation: null,
				stopStatus: null,
			}),
		]);
		expect(execute).toHaveBeenCalledTimes(2);
	});
	it.each([
		[1, "ENABLED", null],
		[0, "ENABLED", "unconfirmed"],
		[1, "STOPPED", "unconfirmed"],
	] as const)(
		"validates observation status against desired state",
		async (desired, status, reason) => {
			const { algorithmInventoryHandler } = await import(
				"@/features/capability-plane/algorithm-control-handler"
			);
			const row = {
				environment: "candidate-a",
				algorithm_id: "poly.market-maker.two-sided",
				desired_enabled: desired,
				revision: 4,
				config: VALID_POLICY,
				risk_start: new Date(0),
				observed_revision: 4,
				leader_epoch: 7,
				build_sha: "sha",
				stop_status: status,
				observed_at: new Date(),
			};
			const result = await algorithmInventoryHandler(
				{ implementationRevision: null, resolveEffectiveKind: () => "min_bet" },
				"candidate-a",
			)(
				{
					execute: vi
						.fn()
						.mockResolvedValueOnce([row])
						.mockResolvedValueOnce([]),
				} as never,
				{},
				"acct",
			);
			expect(result.algorithms[0]?.observation?.availabilityReason).toBe(
				reason,
			);
			expect(result.algorithms[0]?.stopStatus).toBe(
				desired === 1 ? null : "unavailable",
			);
		},
	);
	it.each([
		"missing",
		"revision_mismatch",
		"stale",
		"future_timestamp",
		"unconfirmed",
		null,
	] as const)(
		"returns the saved observation provenance and refusal: %s",
		async (reason) => {
			const { algorithmInventoryHandler } = await import(
				"@/features/capability-plane/algorithm-control-handler"
			);
			const now = Date.now();
			const observedAt = new Date(
				now +
					(reason === "stale"
						? -(MAKER_OBSERVATION_TTL_MS + 1_000)
						: reason === "future_timestamp"
							? 60_000
							: -1_000),
			);
			const stopStatus =
				reason === "unconfirmed"
					? "UNCONFIRMED"
					: reason === "stale"
						? "STOPPING"
						: "STOPPED";
			const row = {
				environment: "candidate-a",
				algorithm_id: "poly.market-maker.two-sided",
				desired_enabled: 0,
				revision: 4,
				config: VALID_POLICY,
				risk_start: new Date(0),
				observed_revision: reason === "revision_mismatch" ? 3 : 4,
				leader_epoch: reason === "missing" ? null : 7,
				build_sha: "sha",
				stop_status: stopStatus,
				observed_at: observedAt,
			};
			const result = await algorithmInventoryHandler(
				{ implementationRevision: null, resolveEffectiveKind: () => "min_bet" },
				"candidate-a",
			)(
				{
					execute: vi
						.fn()
						.mockResolvedValueOnce([row])
						.mockResolvedValueOnce([]),
				} as never,
				{},
				"acct",
			);
			const maker = result.algorithms[0];
			expect(maker?.stopStatus).toBe(
				reason === null ? "confirmed" : "unavailable",
			);
			expect(maker?.configStatus).toBe("available");
			expect(maker?.effectiveConfig).toEqual(VALID_POLICY);
			expect(maker?.riskStartMs).toBe(0);
			expect(maker?.observation).toEqual({
				observedRevision: row.observed_revision,
				leaderEpoch: row.leader_epoch,
				buildSha: "sha",
				status: row.stop_status,
				observedAt: observedAt.toISOString(),
				freshUntil:
					stopStatus === "STOPPED" && reason === null
						? null
						: new Date(
								observedAt.getTime() + MAKER_OBSERVATION_TTL_MS,
							).toISOString(),
				availabilityReason: reason,
				slate: null,
			});
		},
	);

	it("keeps confirmed STOPPED valid indefinitely past TTL without freshUntil expiry (bug.5147)", async () => {
		const { algorithmInventoryHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const observedAt = new Date(Date.now() - 3_600_000);
		const row = {
			environment: "candidate-a",
			algorithm_id: "poly.market-maker.two-sided",
			desired_enabled: 0,
			revision: 4,
			config: VALID_POLICY,
			risk_start: new Date(0),
			observed_revision: 4,
			leader_epoch: 7,
			build_sha: "sha",
			stop_status: "STOPPED",
			observed_at: observedAt,
		};
		const result = await algorithmInventoryHandler(
			{ implementationRevision: null, resolveEffectiveKind: () => "min_bet" },
			"candidate-a",
		)(
			{
				execute: vi.fn().mockResolvedValueOnce([row]).mockResolvedValueOnce([]),
			} as never,
			{},
			"acct",
		);
		const maker = result.algorithms[0];
		expect(maker?.stopStatus).toBe("confirmed");
		expect(maker?.observation).toEqual({
			observedRevision: 4,
			leaderEpoch: 7,
			buildSha: "sha",
			status: "STOPPED",
			observedAt: observedAt.toISOString(),
			freshUntil: null,
			availabilityReason: null,
			slate: null,
		});
	});

	it("returns valid observation.slate and fails closed to null on malformed JSONB, missing, or revision_mismatch", async () => {
		const { algorithmInventoryHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const validSlate = {
			changedAt: "2026-12-15T09:00:00.000Z",
			counts: { candidates: 12, eligible: 4, prepared: 2, active: 1 },
			items: [
				{
					conditionId: "0xabc",
					eventSlug: "nba-lal-bos-2026-12-15",
					title: "NBA LAL BOS · moneyline",
					sport: "nba",
					marketType: "moneyline",
					stage: "quoting",
					startsAt: "2026-12-15T09:10:00.000Z",
					rank: 1,
					score: 3.5,
					liquidityUsd: 4200,
					spreadCents: 2,
				},
			],
		};
		const observedAt = new Date();
		const runWithRow = async (overrides: Record<string, unknown>) =>
			algorithmInventoryHandler(
				{ implementationRevision: null, resolveEffectiveKind: () => "min_bet" },
				"candidate-a",
			)(
				{
					execute: vi
						.fn()
						.mockResolvedValueOnce([
							{
								environment: "candidate-a",
								algorithm_id: "poly.market-maker.two-sided",
								desired_enabled: 1,
								revision: 4,
								config: VALID_POLICY,
								risk_start: new Date(0),
								observed_revision: 4,
								leader_epoch: 7,
								build_sha: "sha",
								stop_status: "ENABLED",
								observed_at: observedAt,
								slate: validSlate,
								...overrides,
							},
						])
						.mockResolvedValueOnce([]),
				} as never,
				{},
				"acct",
			);

		const ok = await runWithRow({});
		expect(ok.algorithms[0]?.observation?.slate).toEqual(validSlate);

		const malformed = await runWithRow({ slate: { bad: true } });
		expect(malformed.algorithms[0]?.observation?.slate).toBeNull();

		const revMismatch = await runWithRow({ observed_revision: 3 });
		expect(revMismatch.algorithms[0]?.observation?.availabilityReason).toBe(
			"revision_mismatch",
		);
		expect(revMismatch.algorithms[0]?.observation?.slate).toBeNull();

		const twentyFiveSecondsOld = await runWithRow({
			observed_at: new Date(Date.now() - 25_000),
		});
		expect(
			twentyFiveSecondsOld.algorithms[0]?.observation?.availabilityReason,
		).toBeNull();
		expect(twentyFiveSecondsOld.algorithms[0]?.observation?.slate).toEqual(
			validSlate,
		);

		const stale = await runWithRow({
			observed_at: new Date(Date.now() - (MAKER_OBSERVATION_TTL_MS + 2_000)),
		});
		expect(stale.algorithms[0]?.observation?.availabilityReason).toBe("stale");
		expect(stale.algorithms[0]?.observation?.slate).toEqual(validSlate);
	});
});

describe("orphan 27a13983 recovery and boot failure handling", () => {
	it.each(["orphan", "controlled"])(
		"drains %s recovery and refuses cancellation when executor creation crosses handover",
		async (kind) => {
			vi.useFakeTimers();
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			let ready!: () => void;
			const construction = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const cancel = vi.fn();
			const read = vi.fn();
			const executor = vi.fn(async () => {
				await construction;
				return {
					cancelOrderWithOutcome: cancel,
					getOrder: read,
					placeIntent: vi.fn(),
				} as never;
			});
			const runtime = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 1,
				buildSha: "sha",
				current: () => true,
				emit: vi.fn(),
				store: {
					listMakerControls: async () =>
						kind === "orphan"
							? []
							: [
									{
										billingAccountId: "acct",
										environment: "production",
										algorithmId: "poly.market-maker.two-sided",
										desiredEnabled: false,
										revision: 2,
										config: VALID_POLICY,
										riskStart: new Date(0),
										updatedAt: new Date(),
									},
								],
					setObservation: vi.fn(),
				},
				ledger: {
					listUnresolvedMakerAccounts: async () => [
						{ billingAccountId: "acct", mode: "live" },
					],
					listMakerRecoveryPage: async () => [
						{ client_order_id: "client", order_id: "venue" },
					],
				} as never,
				executor,
			});
			try {
				await vi.advanceTimersByTimeAsync(50);
				expect(executor).toHaveBeenCalledOnce();
				let drained = false;
				const stop = runtime.stop("handover").then(() => {
					drained = true;
				});
				await vi.advanceTimersByTimeAsync(50);
				expect(drained).toBe(false);
				ready();
				await stop;
				expect(cancel).not.toHaveBeenCalled();
				expect(read).not.toHaveBeenCalled();
			} finally {
				ready();
				await runtime.stop("handover");
				vi.useRealTimers();
			}
		},
	);
	it("sweeps unresolved orphan maker rows with no control row and skips executor when empty", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const cancelOrderWithOutcome = vi.fn(async () => ({
			status: "canceled" as const,
		}));
		const getOrder = vi.fn(async (id: string) => ({
			found: {
				order_id: id,
				status: "canceled" as const,
				filled_size_usdc: 0,
			},
		}));
		const executorFn = vi.fn(async () => ({
			placeIntent: vi.fn(),
			cancelOrderWithOutcome,
			getOrder,
		}));
		const setObservation = vi.fn();
		const emit = vi.fn();
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit,
			store: {
				listMakerControls: vi.fn(async () => []),
				setObservation,
			},
			ledger: {
				listUnresolvedMakerAccounts: vi.fn(async () => [
					{ billingAccountId: "legacy-acct", mode: "live" },
				]),
				listMakerRecoveryPage: vi
					.fn()
					.mockResolvedValueOnce([
						{ client_order_id: "c1", order_id: "venue-1" },
					])
					.mockResolvedValueOnce([]),
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			executor: executorFn as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(100);
			expect(cancelOrderWithOutcome).toHaveBeenCalledWith("venue-1");
			expect(setObservation).not.toHaveBeenCalled();
			const ledgerOps = emit.mock.calls
				.map(([fields]) => fields as Record<string, unknown>)
				.filter((fields) => fields.event === "poly.quote_session.ledger_timing")
				.map((fields) => `${fields.op}:${fields.outcome}`);
			expect(ledgerOps).toEqual(
				expect.arrayContaining([
					"unresolved_maker_accounts:ok",
					"maker_recovery_page:ok",
					"record_maker_cancel_ack:ok",
					"update_status:ok",
				]),
			);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it("does not report ENABLED when boot fails and backs off retries", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const setObservation = vi.fn();
		const boot = vi.fn(async () => undefined);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [row]),
				setObservation,
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: vi.fn(),
		});
		runtime.setBoot(boot);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(boot).toHaveBeenCalledTimes(1);
			expect(setObservation).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1_500);
			expect(boot).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(boot).toHaveBeenCalledTimes(2);
			expect(setObservation).not.toHaveBeenCalled();
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
});

describe("maker control timestamp projection", () => {
	it.each(["2026-12-14T18:15:22.000Z", new Date("2026-12-14T18:15:22.000Z")])(
		"normalizes driver timestamp %s",
		async (updatedAt) => {
			const { createMakerControlStore } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const client = Object.assign(
				() =>
					Object.assign(
						Promise.resolve([
							{
								billing_account_id: "acct",
								environment: "production",
								algorithm_id: "poly.market-maker.two-sided",
								desired_enabled: 0,
								revision: 2,
								config: VALID_POLICY,
								risk_start: updatedAt,
								updated_at: updatedAt,
							},
						]),
						{ cancel: vi.fn() },
					),
				{ array: vi.fn() },
			);
			const rows = await createMakerControlStore({
				$client: client,
			} as never).listMakerControls("production");
			expect(rows[0]?.updatedAt).toEqual(new Date("2026-12-14T18:15:22.000Z"));
		},
	);
	it("rejects an invalid timestamp", async () => {
		const { createMakerControlStore } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const client = Object.assign(
			() =>
				Object.assign(
					Promise.resolve([{ risk_start: "invalid", updated_at: "invalid" }]),
					{ cancel: vi.fn() },
				),
			{ array: vi.fn() },
		);
		await expect(
			createMakerControlStore({ $client: client } as never).listMakerControls(
				"production",
			),
		).rejects.toThrow("Invalid maker control timestamp");
	});
});

describe("maker control query cancellation and dedup (bug.5143)", () => {
	it("cancels an active backend query at 2_500ms, evicts dedup, and rejects with SQLSTATE 57014", async () => {
		vi.useFakeTimers();
		try {
			const { createMakerControlStore } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			let callCount = 0;
			let rejectCancellation!: (error: Error) => void;
			const cancellation = new Promise<void>((_resolve, reject) => {
				rejectCancellation = reject;
			});
			const catchCancellation = vi.spyOn(cancellation, "catch");
			const cancel = vi.fn(() => {
				rejectCancellation(new Error("cancel connection failed"));
				return cancellation;
			});
			const client = vi.fn(() => {
				callCount += 1;
				if (callCount === 1) {
					const query = new Promise<never[]>(() => {});
					return Object.assign(query, {
						state: { pid: 123, secret: 456 },
						active: true,
						cancel,
					});
				}
				return Object.assign(Promise.resolve([]), { cancel: vi.fn() });
			});
			const store = createMakerControlStore({ $client: client } as never);
			const result = store.listMakerControls("local");
			const rejection = result.catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(2_499);
			expect(cancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await expect(rejection).resolves.toMatchObject({ code: "57014" });
			expect(cancel).toHaveBeenCalledOnce();
			expect(catchCancellation).toHaveBeenCalledOnce();
			await expect(store.listMakerControls("local")).resolves.toEqual([]);
			expect(client).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not call cancel when state is unset or active is false, deduplicates concurrent callers, and absorbs late rejections", async () => {
		vi.useFakeTimers();
		try {
			const { createMakerControlStore } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			let resolveFirst!: (rows: never[]) => void;
			let rejectSecond!: (error: Error) => void;
			const firstCancel = vi.fn();
			const secondCancel = vi.fn();
			const client = vi
				.fn()
				.mockImplementationOnce(() => {
					const query = new Promise<never[]>((resolve) => {
						resolveFirst = resolve;
					});
					return Object.assign(query, {
						state: null,
						active: false,
						cancel: firstCancel,
					});
				})
				.mockImplementationOnce(() => {
					const query = new Promise<never[]>((_resolve, reject) => {
						rejectSecond = reject;
					});
					return Object.assign(query, {
						state: { pid: 99, secret: 1 },
						active: false,
						cancel: secondCancel,
					});
				});
			const store = createMakerControlStore({ $client: client } as never);

			// First caller times out at 2_500ms while pre-execute; second caller joins in-flight read.
			const p1 = store.listMakerControls("production");
			const p1Rejection = p1.catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(1_000);
			const p2 = store.listMakerControls("production");
			expect(client).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1_500);
			await expect(p1Rejection).resolves.toMatchObject({ code: "57014" });
			expect(firstCancel).not.toHaveBeenCalled();

			resolveFirst([]);
			await expect(p2).resolves.toEqual([]);
			expect(client).toHaveBeenCalledTimes(1);

			// Pipelined query (state set, active false) must not call cancel; late rejection must not leak.
			const p3 = store.getControl(
				"acct",
				"production",
				"poly.market-maker.two-sided",
			);
			const p3Rejection = p3.catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(2_500);
			await expect(p3Rejection).resolves.toMatchObject({ code: "57014" });
			expect(secondCancel).not.toHaveBeenCalled();
			rejectSecond(new Error("CONNECTION_CLOSED"));
			await vi.advanceTimersByTimeAsync(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("accepts a 1_100ms control read and discards reads slower than 2_500ms in runtime", async () => {
		vi.useFakeTimers();
		try {
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const row = {
				billingAccountId: "acct",
				environment: "production",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				revision: 1,
				config: VALID_POLICY,
				riskStart: new Date(0),
				updatedAt: new Date(),
			};
			let call = 0;
			const listMakerControls = vi.fn(
				() =>
					new Promise<(typeof row)[]>((resolve) => {
						call += 1;
						const delayMs = call === 1 ? 1_100 : 2_600;
						setTimeout(() => resolve([row]), delayMs);
					}),
			);
			const runtime = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 1,
				buildSha: "sha",
				current: () => true,
				emit: vi.fn(),
				store: { listMakerControls, setObservation: vi.fn() },
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						placeIntent: vi.fn(),
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});
			await vi.advanceTimersByTimeAsync(1_150);
			expect(runtime.capture("acct")).not.toBeNull();
			await vi.advanceTimersByTimeAsync(5_500);
			// Second read took 2_600ms (> 2_500ms) so it was discarded and the 5_000ms fence expired.
			expect(runtime.capture("acct")).toBeNull();
			await runtime.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("persists observation.slate write-on-change only and tracks live revision bumps", async () => {
		vi.useFakeTimers();
		try {
			const { createMakerControlStore, startMakerControlRuntime } =
				await import("@/features/algorithms/market-maker/runtime");

			const execute = vi
				.fn()
				.mockResolvedValueOnce([{ owned: true, changed: true }])
				.mockResolvedValueOnce([{ owned: true, changed: false }]);
			const store = createMakerControlStore({
				$client: { unsafe: execute },
			} as never);
			await expect(
				store.setObservationSlate(
					{
						billingAccountId: "acct",
						environment: "local",
						algorithmId: "poly.market-maker.two-sided",
					},
					{
						observedRevision: 4,
						slateDigest: "digest-1",
						slate: { changedAt: "2026-12-15T00:00:00.000Z" },
					},
				),
			).resolves.toBe(true);
			await expect(
				store.setObservationSlate(
					{
						billingAccountId: "acct",
						environment: "local",
						algorithmId: "poly.market-maker.two-sided",
					},
					{
						observedRevision: 4,
						slateDigest: "digest-1",
						slate: { changedAt: "2026-12-15T00:00:00.000Z" },
					},
				),
			).resolves.toBe(false);

			let currentRevision = 1;
			const slateWrites: Array<{
				observedRevision: number;
				slateDigest: string;
			}> = [];
			const emit = vi.fn();
			const runtime = startMakerControlRuntime({
				environment: "local",
				leaderEpoch: 1,
				buildSha: "sha-slate",
				current: () => true,
				emit,
				store: {
					listMakerControls: async () => [
						{
							billingAccountId: "acct",
							environment: "local",
							algorithmId: "poly.market-maker.two-sided",
							desiredEnabled: false,
							revision: currentRevision,
							config: VALID_POLICY,
							riskStart: new Date(0),
							updatedAt: new Date(),
						},
					],
					setObservation: vi.fn(async () => {}),
					setObservationSlate: vi.fn(async (_key, val) => {
						slateWrites.push({
							observedRevision: val.observedRevision,
							slateDigest: val.slateDigest,
						});
						return true;
					}),
				},
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						placeIntent: vi.fn(),
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});

			const snapshot = {
				changedAt: "2026-12-15T00:00:00.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 1, active: 0 },
				items: [],
				digest: "digest-a",
			};
			runtime.reportSlate("acct", "poly.market-maker.two-sided", snapshot);
			await vi.advanceTimersByTimeAsync(1_200);
			expect(slateWrites).toEqual([
				{ observedRevision: 1, slateDigest: "digest-a" },
			]);

			// Reporting the identical digest again emits zero extra DB writes.
			runtime.reportSlate("acct", "poly.market-maker.two-sided", {
				...snapshot,
				changedAt: "2026-12-15T00:01:00.000Z",
			});
			await vi.advanceTimersByTimeAsync(100);
			expect(slateWrites).toHaveLength(1);

			// Bumping revision without rebooting observer uses the live revision.
			currentRevision = 2;
			await vi.advanceTimersByTimeAsync(1_200);
			runtime.reportSlate("acct", "poly.market-maker.two-sided", {
				...snapshot,
				digest: "digest-b",
			});
			await vi.advanceTimersByTimeAsync(100);
			expect(slateWrites).toContainEqual({
				observedRevision: 2,
				slateDigest: "digest-b",
			});
			expect(
				emit.mock.calls.some(
					([fields]) =>
						fields.phase === "slate_persisted" && fields.written === 1,
				),
			).toBe(true);
			await runtime.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not tight-loop when setObservationSlate rejects, and retries on next trigger", async () => {
		vi.useFakeTimers();
		try {
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const emit = vi.fn();
			const setObservationSlate = vi
				.fn()
				.mockRejectedValue(new Error("transient_db_error"));
			const runtime = startMakerControlRuntime({
				environment: "local",
				leaderEpoch: 1,
				buildSha: "sha-slate-retry",
				current: () => true,
				emit,
				store: {
					listMakerControls: async () => [
						{
							billingAccountId: "acct",
							environment: "local",
							algorithmId: "poly.market-maker.two-sided",
							desiredEnabled: false,
							revision: 1,
							config: VALID_POLICY,
							riskStart: new Date(0),
							updatedAt: new Date(),
						},
					],
					setObservation: vi.fn(async () => {}),
					setObservationSlate,
				},
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						placeIntent: vi.fn(),
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});

			const snapshot = {
				changedAt: "2026-12-15T00:00:00.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 1, active: 0 },
				items: [],
				digest: "digest-fail",
			};
			runtime.reportSlate("acct", "poly.market-maker.two-sided", snapshot);
			await vi.advanceTimersByTimeAsync(500);
			// Only the two initial observe() transitions (STOPPING -> STOPPED) attempted a flush;
			// failures must not re-enter flushSlate in a tight microtask loop.
			const callsAfterRejects = setObservationSlate.mock.calls.length;
			expect(callsAfterRejects).toBeLessThanOrEqual(2);
			expect(emit).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "slate_persist_failed",
					revision: 1,
				}),
				"maker slate persistence failed",
			);

			// Next scan trigger retries cleanly and succeeds once.
			setObservationSlate.mockResolvedValueOnce(true);
			runtime.reportSlate("acct", "poly.market-maker.two-sided", snapshot);
			await vi.advanceTimersByTimeAsync(100);
			expect(setObservationSlate).toHaveBeenCalledTimes(callsAfterRejects + 1);
			await runtime.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("recovers cleanly on real postgres.js after slow cold-connect handshakes without stranding connecting sockets", async () => {
		const startFakePgServer = (handshakeDelayMs: number) =>
			new Promise<{
				port: number;
				close: () => Promise<void>;
			}>((resolve) => {
				const srv = net.createServer((sock) => {
					let authed = false;
					sock.on("data", () => {
						if (!authed) {
							authed = true;
							setTimeout(() => {
								if (sock.destroyed) return;
								const authOk = Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0]);
								const rfq = Buffer.from([90, 0, 0, 0, 5, 73]);
								sock.write(Buffer.concat([authOk, rfq]));
							}, handshakeDelayMs);
						} else {
							setTimeout(() => {
								if (sock.destroyed) return;
								const cc = Buffer.from([
									67, 0, 0, 0, 13, 83, 69, 76, 69, 67, 84, 32, 48, 0,
								]);
								const rfq = Buffer.from([90, 0, 0, 0, 5, 73]);
								sock.write(
									Buffer.concat([
										Buffer.from([49, 0, 0, 0, 4]),
										Buffer.from([50, 0, 0, 0, 4]),
										cc,
										rfq,
									]),
								);
							}, 5);
						}
					});
				});
				srv.listen(0, "127.0.0.1", () => {
					const addr = srv.address();
					if (!addr || typeof addr === "string") {
						throw new Error("Expected TCP port");
					}
					resolve({
						port: addr.port,
						close: () => new Promise<void>((r) => srv.close(() => r())),
					});
				});
			});

		const { createMakerControlStore } = await import(
			"@/features/algorithms/market-maker/runtime"
		);

		// Case 1: 1_100ms EU->US cold connect completes within the 2_500ms budget on the first poll.
		const srv1 = await startFakePgServer(1_100);
		const sql1 = postgres(`postgres://u:p@127.0.0.1:${srv1.port}/db`, {
			max: 1,
			fetch_types: false,
			idle_timeout: 20,
		});
		try {
			const db1 = drizzle(sql1);
			const store1 = createMakerControlStore(db1 as never, db1 as never);
			await expect(store1.listMakerControls("production")).resolves.toEqual([]);
		} finally {
			await sql1.end({ timeout: 0 });
			await srv1.close();
		}

		// Case 2: Extreme 2_700ms cold connect exceeds 2_500ms on max:1 pool; poll 1 rejects 57014
		// without stranding the connecting socket, and poll 2 succeeds once the handshake finishes.
		const srv2 = await startFakePgServer(2_700);
		const sql2 = postgres(`postgres://u:p@127.0.0.1:${srv2.port}/db`, {
			max: 1,
			fetch_types: false,
			idle_timeout: 20,
		});
		try {
			const db2 = drizzle(sql2);
			const store2 = createMakerControlStore(db2 as never, db2 as never);
			await expect(
				store2.listMakerControls("production"),
			).rejects.toMatchObject({
				code: "57014",
			});
			await new Promise((r) => setTimeout(r, 350));
			await expect(store2.listMakerControls("production")).resolves.toEqual([]);
		} finally {
			await sql2.end({ timeout: 0 });
			await srv2.close();
		}
	});
});

describe("active-session control-read liveness grace (bug.5164)", () => {
	const baseRow = (over: Record<string, unknown> = {}) => ({
		billingAccountId: "acct",
		environment: "production",
		algorithmId: "poly.market-maker.two-sided",
		desiredEnabled: true,
		revision: 1,
		config: VALID_POLICY,
		riskStart: new Date(0),
		updatedAt: new Date(0),
		...over,
	});

	it("keeps running active sessions alive across <30s read_failed outages while failing capture/place closed at 5s and logging throttled grace", async () => {
		vi.useFakeTimers();
		const { MAKER_CONTROL_STALE_TEARDOWN_MS, startMakerControlRuntime } =
			await import("@/features/algorithms/market-maker/runtime");
		expect(MAKER_CONTROL_STALE_TEARDOWN_MS).toBe(MAKER_OBSERVATION_TTL_MS);

		let failMode: "none" | "reject" = "none";
		const listMakerControls = vi.fn(async () => {
			if (failMode === "reject") {
				throw Object.assign(new Error("timeout"), { code: "57014" });
			}
			return [baseRow()];
		});
		const emit = vi.fn();
		const sessionStop = vi.fn(async () => {});
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha-grace",
			current: () => true,
			emit,
			store: { listMakerControls, setObservation: vi.fn() },
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () =>
				({
					placeIntent: vi.fn(),
					cancelOrderWithOutcome: vi.fn(),
					getOrder: vi.fn(),
				}) as never,
		});
		runtime.setBoot(async () => sessionStop);

		try {
			await vi.advanceTimersByTimeAsync(1_100);
			expect(sessionStop).not.toHaveBeenCalled();
			const cap1 = runtime.capture("acct");
			expect(cap1?.()).toBe(true);

			// Outage 1: read_failed for 12s (>5s dispatch fence, <30s active-session teardown).
			failMode = "reject";
			await vi.advanceTimersByTimeAsync(12_000);
			expect(sessionStop).not.toHaveBeenCalled();
			expect(runtime.capture("acct")).toBeNull();
			expect(cap1?.()).toBe(false);

			const placeFenceDecisions: boolean[] = [];
			await runtime.place(
				"acct",
				{
					placeIntent: async (_intent, fence) => {
						placeFenceDecisions.push(fence?.() ?? true);
						return { orderId: "o1" } as never;
					},
					cancelOrderWithOutcome: vi.fn(),
					getOrder: vi.fn(),
				},
				{} as never,
			);
			expect(placeFenceDecisions).toEqual([false]);

			const graceLogsOutage1 = emit.mock.calls.filter(
				([f]) => f.phase === "control_read_grace",
			);
			expect(graceLogsOutage1).toHaveLength(1);

			// Recovery resets grace throttle without ever stopping the session; second outage logs once again.
			failMode = "none";
			await vi.advanceTimersByTimeAsync(1_200);
			expect(sessionStop).not.toHaveBeenCalled();
			expect(runtime.capture("acct")?.()).toBe(true);

			failMode = "reject";
			await vi.advanceTimersByTimeAsync(7_000);
			expect(sessionStop).not.toHaveBeenCalled();
			const graceLogsOutage2 = emit.mock.calls.filter(
				([f]) => f.phase === "control_read_grace",
			);
			expect(graceLogsOutage2).toHaveLength(2);

			// Crossing >30s without a fresh read tears down immediately.
			await vi.advanceTimersByTimeAsync(25_000);
			expect(sessionStop).toHaveBeenCalledTimes(1);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});

	it("revokes the adopted market during a control outage while another market still awaits warm enable", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		let fail = false;
		let resume!: () => void;
		const pending = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const active = new Set<string>();
		const disable = vi.fn(async () => {
			active.clear();
		});
		const rt = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "warm",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: async () => {
					if (fail) throw new Error("offline");
					return [baseRow()];
				},
				setObservation: vi.fn(),
			},
			ledger: { listMakerRecoveryPage: async () => [] } as never,
			executor: async () => ({}) as never,
		});
		try {
			rt.setObserver(async () => ({
				enable: async () => {
					active.add("A");
					await pending;
				},
				disable,
				stop: async () => {},
			}));
			await vi.advanceTimersByTimeAsync(2100);
			expect(active.has("A")).toBe(true);
			fail = true;
			await vi.advanceTimersByTimeAsync(28000);
			expect(active.has("A")).toBe(true);
			await vi.advanceTimersByTimeAsync(3100);
			expect(active.size).toBe(0);
			expect(disable).toHaveBeenCalledWith("cancel_orders", expect.any(Number));
			resume();
			await vi.advanceTimersByTimeAsync(100);
			expect(active.size).toBe(0);
		} finally {
			resume();
			await rt.stop();
			vi.useRealTimers();
		}
	});

	it("never lets >2.5s discarded reads extend the 30s grace window and tears down at 0ms on disable/revision/policy/leader-loss/missing-row", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);

		let leader = true;
		let mode: "ok" | "slow" | "off" | "rev2" | "policy" | "empty" = "ok";
		const listMakerControls = vi.fn(async () => {
			if (mode === "slow") {
				await new Promise((r) => setTimeout(r, 2_600));
				return [baseRow()];
			}
			if (mode === "off")
				return [baseRow({ desiredEnabled: false, revision: 2 })];
			if (mode === "rev2") return [baseRow({ revision: 2 })];
			if (mode === "policy") {
				return [
					baseRow({
						revision: 2,
						config: { ...VALID_POLICY, maxMarkets: 2 },
					}),
				];
			}
			if (mode === "empty") return [];
			return [baseRow()];
		});
		const stops1: ReturnType<typeof vi.fn>[] = [];
		const makeRuntime = () => {
			const stopFn = vi.fn(async () => {});
			stops1.push(stopFn);
			const rt = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 1,
				buildSha: "sha-teardown",
				current: () => leader,
				emit: vi.fn(),
				store: { listMakerControls, setObservation: vi.fn() },
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						placeIntent: vi.fn(),
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});
			rt.setBoot(async () => stopFn);
			return { rt, stopFn };
		};

		try {
			// Case A: slow (>2.5s) discarded reads cannot extend grace past 30s.
			const a = makeRuntime();
			await vi.advanceTimersByTimeAsync(1_100);
			mode = "slow";
			await vi.advanceTimersByTimeAsync(25_000);
			expect(a.stopFn).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(6_000);
			expect(a.stopFn).toHaveBeenCalledTimes(1);
			await a.rt.stop();

			// Case B: immediate 0ms teardown on Off, revision bump, policy change, missing row, and leader loss.
			for (const trigger of [
				"off",
				"rev2",
				"policy",
				"empty",
				"leader",
			] as const) {
				leader = true;
				mode = "ok";
				const c = makeRuntime();
				await vi.advanceTimersByTimeAsync(1_100);
				expect(c.stopFn).not.toHaveBeenCalled();
				if (trigger === "leader") {
					leader = false;
				} else {
					mode = trigger;
				}
				await vi.advanceTimersByTimeAsync(1_100);
				expect(c.stopFn).toHaveBeenCalledTimes(1);
				await c.rt.stop();
			}

			// Case C: un-started / recovering account never boots on stale (>5s) control reads.
			leader = true;
			mode = "ok";
			let bootAllowed = false;
			const bootSpy = vi.fn(async () => async () => {});
			const pendingRt = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 1,
				buildSha: "sha-noboot",
				current: () => true,
				emit: vi.fn(),
				store: { listMakerControls, setObservation: vi.fn() },
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						placeIntent: vi.fn(),
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});
			await vi.advanceTimersByTimeAsync(1_100);
			mode = "slow";
			await vi.advanceTimersByTimeAsync(5_500);
			bootAllowed = true;
			pendingRt.setBoot(() =>
				bootAllowed ? bootSpy() : Promise.resolve(undefined),
			);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(bootSpy).not.toHaveBeenCalled();
			await pendingRt.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe.skipIf(!process.env.MAKER_CONTROL_LOCAL_DB_URL)(
	"local postgres maker control",
	() => {
		it("reads the native driver timestamp and acknowledges Off after recovery", async () => {
			const { createServiceDbClient } = await import(
				"@cogni/db-client/service"
			);
			const { createMakerControlStore } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const url = process.env.MAKER_CONTROL_LOCAL_DB_URL;
			if (
				!url ||
				!/^postgres(?:ql)?:\/\/(?:localhost|127\.0\.0\.1):55489\/[^/?]+$/.test(
					url,
				)
			)
				throw new Error("Expected isolated local postgres on port 55489");
			const db = createServiceDbClient(url);
			const account = `maker-control-test-${crypto.randomUUID()}`;
			await db.$client`insert into poly_algorithm_controls (billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start) values (${account}, 'local', 'poly.market-maker.two-sided', 0, 2, '{}'::jsonb, now())`;
			const store = createMakerControlStore(db);
			const rows = await store.listMakerControls("local");
			expect(rows.some((r) => r.billingAccountId === account)).toBe(true);
			const row = rows.find((r) => r.billingAccountId === account);
			expect(row?.updatedAt).toBeInstanceOf(Date);
			expect(row?.desiredEnabled).toBe(false);
			const emit = vi.fn();
			const runtime = startMakerControlRuntime({
				environment: "local",
				leaderEpoch: 1,
				buildSha: "local-timestamp-proof",
				current: () => true,
				emit,
				store,
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
						placeIntent: vi.fn(),
					}) as never,
			});
			try {
				await vi.waitFor(
					async () => {
						const observations =
							await db.$client`select observed_revision, stop_status from poly_algorithm_observations where billing_account_id = ${account} and environment = 'local' and algorithm_id = 'poly.market-maker.two-sided' and build_sha = 'local-timestamp-proof'`;
						expect(observations[0]).toMatchObject({
							observed_revision: row?.revision,
							stop_status: "STOPPED",
						});
					},
					{ timeout: 5000, interval: 50 },
				);
				expect(
					emit.mock.calls.some(([fields]) => fields.phase === "read_failed"),
				).toBe(false);
			} finally {
				await runtime.stop();
				await db.$client`delete from poly_algorithm_observations where billing_account_id = ${account}`;
				await db.$client`delete from poly_algorithm_controls where billing_account_id = ${account}`;
				await db.$client.end();
			}
		});
	},
);

describe("maker warm handover recovery & mismatch guards (bug.5165)", () => {
	it.each([true, false])(
		"retains live submissions and isolates only verified warm identities (verified=%s)",
		async (verified) => {
			vi.useFakeTimers();
			try {
				const { startMakerControlRuntime } = await import(
					"@/features/algorithms/market-maker/runtime"
				);
				const { computeMarketMakerConfigHash } = await import(
					"@/bootstrap/jobs/market-maker-quote.job"
				);
				expect(
					computeMarketMakerConfigHash(
						VALID_POLICY.config,
						VALID_POLICY.market,
						1,
						"paper",
					),
				).not.toBe(
					computeMarketMakerConfigHash(
						VALID_POLICY.config,
						VALID_POLICY.market,
						1,
						"live",
					),
				);

				const activeCondition =
					"0x1111111111111111111111111111111111111111111111111111111111111111";
				const orphanCondition =
					"0x2222222222222222222222222222222222222222222222222222222222222222";
				const canceledOrderIds: string[] = [];
				const observerCalls: string[] = [];
				const markedErrors: string[] = [];
				let activeOrderId: string | null = null;
				const controlRow = {
					billingAccountId: "acct",
					environment: "production",
					algorithmId: "poly.market-maker.two-sided",
					desiredEnabled: true,
					revision: 4,
					config: VALID_POLICY,
					riskStart: new Date(0),
					updatedAt: new Date(0),
					priorObservedRevision: 4,
					priorStopStatus: "ENABLED" as const,
				};
				const runtime1 = startMakerControlRuntime({
					environment: "production",
					leaderEpoch: 1,
					buildSha: "sha",
					current: () => true,
					emit: vi.fn(),
					store: {
						listMakerControls: vi.fn(async () => [{ ...controlRow }]),
						setObservation: vi.fn(async () => {}),
					},
					stateStore: {
						loadState: vi.fn(async () => []),
						listActiveForRecovery: vi.fn(async () => [activeCondition]),
						upsertCondition: vi.fn(async () => {}),
						clearActiveForAccount: vi.fn(async () => {}),
						pruneExpired: vi.fn(async () => 0),
					},
					plannerDigest: "digest-v1",
					deriveConfigHash: (_ctrl, venue) =>
						venue === "live" ? "cfg-live" : "cfg-paper",
					resolveVenue: async () => "live",
					ledger: {
						listMakerRecoveryPage: vi.fn(async () => [
							{
								client_order_id: "coid-active-ack",
								order_id: "ord-active",
								status: "open",
								attributes: { condition_id: activeCondition },
								created_at: new Date(),
								updated_at: new Date(),
							},
							{
								client_order_id: "coid-active-unacked",
								order_id: activeOrderId,
								billing_account_id: "acct",
								mode: "live",
								target_id: marketMakerTargetId(activeCondition),
								status: "pending",
								attributes: {
									condition_id: activeCondition,
									...(verified ? { token_id: "123", size_usdc: 2.4 } : {}),
								},
								created_at: new Date(0),
								updated_at: new Date(),
							},
							{
								client_order_id: "coid-orphan",
								order_id: "ord-orphan",
								status: "open",
								attributes: { condition_id: orphanCondition },
								created_at: new Date(),
								updated_at: new Date(),
							},
						]),
						updateStatus: vi.fn(async () => {}),
						markError: vi.fn(async (p: { client_order_id: string }) => {
							markedErrors.push(p.client_order_id);
						}),
						recordMakerCancelAck: vi.fn(async () => {}),
					} as never,
					executor: async () =>
						({
							cancelOrderWithOutcome: vi.fn(async (id: string) => {
								canceledOrderIds.push(id);
								return { status: "canceled" };
							}),
							getOrder: vi.fn(async (id: string) => ({
								found: {
									order_id: id,
									client_order_id: "coid-orphan",
									status: "canceled",
									filled_size_usdc: 0,
								},
							})),
							placeIntent: vi.fn(),
						}) as never,
				});
				runtime1.setObserver(async () => ({
					enable: async () => {
						observerCalls.push("enable");
					},
					disable: async (mode?: string) => {
						observerCalls.push(`disable:${mode ?? "cancel_orders"}`);
					},
					stop: async (mode?: string) => {
						observerCalls.push(`stop:${mode ?? "cancel_orders"}`);
					},
				}));
				await vi.advanceTimersByTimeAsync(100);
				expect(canceledOrderIds).toEqual(["ord-orphan"]);
				expect(observerCalls.includes("enable")).toBe(verified);
				await vi.advanceTimersByTimeAsync(360_000);
				expect(observerCalls.includes("enable")).toBe(verified);
				expect(markedErrors).toEqual([]);
				expect(canceledOrderIds).not.toContain("ord-active");
				activeOrderId = "ord-reconciled";
				await vi.advanceTimersByTimeAsync(120_000);
				expect(observerCalls).toContain("enable");
				await runtime1.stop("handover");
				expect(observerCalls).toEqual(["enable", "stop:handover"]);
				expect(markedErrors).toEqual([]);

				// Verify revision, plannerDigest, configHash/venue, and desiredEnabled=false ALL cancel ord-active instead of excluding.
				for (const variant of [
					{
						name: "priorObservedRevision mismatch",
						row: { ...controlRow, priorObservedRevision: 3 },
						digest: "digest-v1",
						listActive: async () => [activeCondition],
					},
					{
						name: "plannerDigest mismatch (empty listActiveForRecovery)",
						row: { ...controlRow },
						digest: "digest-v2",
						listActive: async (key: {
							plannerDigest: string;
							configHash: string;
						}) =>
							key.plannerDigest === "digest-v1" && key.configHash === "cfg-live"
								? [activeCondition]
								: [],
					},
					{
						name: "venue flip paper->live configHash mismatch",
						row: { ...controlRow },
						digest: "digest-v1",
						listActive: async (key: { configHash: string }) =>
							key.configHash === "cfg-paper" ? [activeCondition] : [],
					},
					{
						name: "desiredEnabled Off",
						row: { ...controlRow, desiredEnabled: false },
						digest: "digest-v1",
						listActive: async () => [activeCondition],
					},
				]) {
					const canceledVariant: string[] = [];
					const rt = startMakerControlRuntime({
						environment: "production",
						leaderEpoch: 2,
						buildSha: "sha",
						current: () => true,
						emit: vi.fn(),
						store: {
							listMakerControls: vi.fn(async () => [variant.row]),
							setObservation: vi.fn(async () => {}),
						},
						stateStore: {
							loadState: vi.fn(async () => []),
							listActiveForRecovery: vi.fn(variant.listActive),
							upsertCondition: vi.fn(async () => {}),
							clearActiveForAccount: vi.fn(async () => {}),
							pruneExpired: vi.fn(async () => 0),
						},
						plannerDigest: variant.digest,
						deriveConfigHash: (_ctrl, venue) =>
							venue === "live" ? "cfg-live" : "cfg-paper",
						resolveVenue: async () => "live",
						ledger: {
							listMakerRecoveryPage: vi.fn(
								async ({ mode }: { mode: string }) =>
									mode === "live"
										? [
												{
													client_order_id: "coid-active-ack",
													order_id: "ord-active",
													status: "open",
													attributes: { condition_id: activeCondition },
													created_at: new Date(),
													updated_at: new Date(),
												},
											]
										: [],
							),
							updateStatus: vi.fn(async () => {}),
							recordMakerCancelAck: vi.fn(async () => {}),
						} as never,
						executor: async () =>
							({
								cancelOrderWithOutcome: vi.fn(async (id: string) => {
									canceledVariant.push(id);
									return { status: "canceled" };
								}),
								getOrder: vi.fn(async (id: string) => ({
									found: {
										order_id: id,
										client_order_id: "coid-active-ack",
										status: "canceled",
										filled_size_usdc: 0,
									},
								})),
								placeIntent: vi.fn(),
							}) as never,
					});
					await vi.advanceTimersByTimeAsync(100);
					expect(canceledVariant, variant.name).toEqual(["ord-active"]);
					await rt.stop();
				}

				// Verify stop("handover") preserves handover mode even if observeBoot or enable() resolves AFTER stop("handover") begins!
				let resolveBoot!: (h: {
					enable: () => Promise<void>;
					disable: (mode?: "cancel_orders" | "handover") => Promise<void>;
					stop: (mode?: "cancel_orders" | "handover") => Promise<void>;
				}) => void;
				const raceCalls: string[] = [];
				const rtRace = startMakerControlRuntime({
					environment: "production",
					leaderEpoch: 3,
					buildSha: "sha",
					current: () => true,
					emit: vi.fn(),
					store: {
						listMakerControls: vi.fn(async () => [{ ...controlRow }]),
						setObservation: vi.fn(async () => {}),
					},
					ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
					executor: async () => ({}) as never,
				});
				rtRace.setObserver(
					() =>
						new Promise((resolve) => {
							resolveBoot = resolve;
						}),
				);
				await vi.advanceTimersByTimeAsync(50);
				const stopPromise = rtRace.stop("handover");
				resolveBoot({
					enable: async () => {
						raceCalls.push("enable");
					},
					disable: async (m) => {
						raceCalls.push(`disable:${m ?? "cancel_orders"}`);
					},
					stop: async (m) => {
						raceCalls.push(`stop:${m ?? "cancel_orders"}`);
					},
				});
				await stopPromise;
				await vi.advanceTimersByTimeAsync(50);
				expect(raceCalls).toEqual(["stop:handover"]);

				// Verify live controlRevision propagates into reused observer enable/disable across desiredEnabled toggles.
				const toggleRow = {
					...controlRow,
					billingAccountId: "acct-rev-prop",
					revision: 1,
					desiredEnabled: false,
					priorObservedRevision: null as number | null,
					priorStopStatus: null as "ENABLED" | null,
				};
				const toggleCalls: string[] = [];
				const rtRev = startMakerControlRuntime({
					environment: "production",
					leaderEpoch: 4,
					buildSha: "sha",
					current: () => true,
					emit: vi.fn(),
					store: {
						listMakerControls: vi.fn(async () => [{ ...toggleRow }]),
						setObservation: vi.fn(async () => {}),
					},
					ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
					executor: async () => ({}) as never,
				});
				rtRev.setObserver(async (c) => {
					toggleCalls.push(`boot:${c.revision}`);
					return {
						enable: async (rev) => {
							toggleCalls.push(`enable:${rev ?? "none"}`);
						},
						disable: async (m, rev) => {
							toggleCalls.push(
								`disable:${m ?? "cancel_orders"}:${rev ?? "none"}`,
							);
						},
						stop: async (m) => {
							toggleCalls.push(`stop:${m ?? "cancel_orders"}`);
						},
					};
				});
				await vi.advanceTimersByTimeAsync(20);
				toggleRow.desiredEnabled = true;
				toggleRow.revision = 2;
				await vi.advanceTimersByTimeAsync(1_100);
				toggleRow.desiredEnabled = false;
				toggleRow.revision = 3;
				await vi.advanceTimersByTimeAsync(1_100);
				toggleRow.desiredEnabled = true;
				toggleRow.revision = 4;
				await vi.advanceTimersByTimeAsync(1_100);
				await rtRev.stop();
				expect(toggleCalls).toEqual([
					"boot:1",
					"enable:2",
					"disable:cancel_orders:3",
					"enable:4",
					"disable:cancel_orders:none",
					"stop:cancel_orders",
				]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("propagates live/paused revision bumps, handles boot off-flip, and fails closed on warm recovery dependency errors", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const controlRow = {
			billingAccountId: "acct-sync",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(0),
			priorObservedRevision: null as number | null,
			priorStopStatus: null as "ENABLED" | null,
		};
		try {
			// 1. Live revision bump & paused revision bump (with !observerPolicyChanged)
			const syncCalls: string[] = [];
			const rtSync = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 1,
				buildSha: "sha",
				current: () => true,
				emit: vi.fn(),
				store: {
					listMakerControls: vi.fn(async () => [{ ...controlRow }]),
					setObservation: vi.fn(async () => {}),
				},
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () => ({}) as never,
			});
			rtSync.setObserver(async (c) => {
				syncCalls.push(`boot:${c.revision}`);
				return {
					enable: async (rev) => {
						syncCalls.push(`enable:${rev ?? "none"}`);
					},
					disable: async (m, rev) => {
						syncCalls.push(`disable:${m ?? "cancel_orders"}:${rev ?? "none"}`);
					},
					stop: async (m) => {
						syncCalls.push(`stop:${m ?? "cancel_orders"}`);
					},
				};
			});
			await vi.advanceTimersByTimeAsync(20);
			// Live rev 1 -> 2 while desiredEnabled=true and !observerPolicyChanged (advance past recovery backoff)
			controlRow.revision = 2;
			await vi.advanceTimersByTimeAsync(3_100);
			// Paused at rev 3, then paused rev bump 3 -> 4
			controlRow.desiredEnabled = false;
			controlRow.revision = 3;
			await vi.advanceTimersByTimeAsync(1_100);
			controlRow.revision = 4;
			await vi.advanceTimersByTimeAsync(1_100);
			await rtSync.stop("handover");
			expect(syncCalls).toEqual([
				"boot:1",
				"enable:1",
				"disable:cancel_orders:2",
				"enable:2",
				"disable:cancel_orders:3",
				"disable:cancel_orders:4",
				"stop:handover",
			]);

			// 2. Boot off-flip while listMakerRecoveryPage pauses before enable() runs
			let releaseRecovery!: () => void;
			const bootOffRow = {
				...controlRow,
				billingAccountId: "acct-bootoff",
				desiredEnabled: true,
				revision: 1,
			};
			const bootOffCalls: string[] = [];
			const rtBootOff = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 2,
				buildSha: "sha",
				current: () => true,
				emit: vi.fn(),
				store: {
					listMakerControls: vi.fn(async () => [{ ...bootOffRow }]),
					setObservation: vi.fn(async () => {}),
				},
				ledger: {
					listMakerRecoveryPage: vi.fn(
						() =>
							new Promise((resolve) => {
								releaseRecovery = () => resolve([]);
							}),
					),
				} as never,
				executor: async () => ({}) as never,
			});
			rtBootOff.setObserver(async (c) => {
				bootOffCalls.push(`boot:${c.revision}`);
				return {
					enable: async (rev) => {
						bootOffCalls.push(`enable:${rev ?? "none"}`);
					},
					disable: async (m, rev) => {
						bootOffCalls.push(
							`disable:${m ?? "cancel_orders"}:${rev ?? "none"}`,
						);
					},
					stop: async (m) => {
						bootOffCalls.push(`stop:${m ?? "cancel_orders"}`);
					},
				};
			});
			await vi.advanceTimersByTimeAsync(20);
			bootOffRow.desiredEnabled = false;
			bootOffRow.revision = 2;
			await vi.advanceTimersByTimeAsync(1_100);
			releaseRecovery();
			await vi.advanceTimersByTimeAsync(20);
			await rtBootOff.stop();
			expect(bootOffCalls).toEqual([
				"boot:1",
				"disable:cancel_orders:2",
				"stop:cancel_orders",
			]);

			// 3. Warm-eligible recovery fails closed on listActiveForRecovery and resolveVenue errors
			const warmConditionId = `0x${"ab".repeat(32)}`;
			const warmRow = {
				...controlRow,
				billingAccountId: "acct-warmfail",
				desiredEnabled: true,
				revision: 5,
				priorObservedRevision: 5,
				priorStopStatus: "ENABLED" as const,
			};
			let failListActive = true;
			const emitWarmA = vi.fn();
			const cancelA = vi.fn();
			const rtWarmA = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 3,
				buildSha: "sha",
				current: () => true,
				emit: emitWarmA,
				store: {
					listMakerControls: vi.fn(async () => [{ ...warmRow }]),
					setObservation: vi.fn(async () => {}),
				},
				stateStore: {
					loadState: vi.fn(async () => []),
					listActiveForRecovery: vi.fn(async () => {
						if (failListActive) {
							failListActive = false;
							throw new Error("read_timeout_57014");
						}
						return [warmConditionId];
					}),
					upsertCondition: vi.fn(async () => {}),
					clearActiveForAccount: vi.fn(async () => {}),
					pruneExpired: vi.fn(async () => 0),
				},
				plannerDigest: "dig-v1",
				deriveConfigHash: () => "cfg-v1",
				resolveVenue: async () => "live",
				ledger: {
					listMakerRecoveryPage: vi.fn(async () => [
						{
							client_order_id: "coid-warm",
							order_id: "ord-warm",
							status: "open",
							attributes: { condition_id: warmConditionId },
							created_at: new Date(),
							updated_at: new Date(),
						},
					]),
				} as never,
				executor: async () =>
					({ cancelOrderWithOutcome: cancelA, getOrder: vi.fn() }) as never,
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(cancelA).not.toHaveBeenCalled();
			expect(
				emitWarmA.mock.calls.some(([f]) => f.phase === "recovery_failed"),
			).toBe(true);
			await vi.advanceTimersByTimeAsync(3_000);
			expect(cancelA).not.toHaveBeenCalled();
			await rtWarmA.stop();

			const emitWarmB = vi.fn();
			const cancelB = vi.fn();
			const rtWarmB = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 4,
				buildSha: "sha",
				current: () => true,
				emit: emitWarmB,
				store: {
					listMakerControls: vi.fn(async () => [{ ...warmRow }]),
					setObservation: vi.fn(async () => {}),
				},
				stateStore: {
					loadState: vi.fn(async () => []),
					listActiveForRecovery: vi.fn(async () => [warmConditionId]),
					upsertCondition: vi.fn(async () => {}),
					clearActiveForAccount: vi.fn(async () => {}),
					pruneExpired: vi.fn(async () => 0),
				},
				plannerDigest: "dig-v1",
				deriveConfigHash: () => "cfg-v1",
				resolveVenue: async () => {
					throw new Error("resolve_venue_53300");
				},
				ledger: {
					listMakerRecoveryPage: vi.fn(async () => [
						{
							client_order_id: "coid-warm",
							order_id: "ord-warm",
							status: "open",
							attributes: { condition_id: warmConditionId },
							created_at: new Date(),
							updated_at: new Date(),
						},
					]),
				} as never,
				executor: async () =>
					({ cancelOrderWithOutcome: cancelB, getOrder: vi.fn() }) as never,
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(cancelB).not.toHaveBeenCalled();
			expect(
				emitWarmB.mock.calls.some(([f]) => f.phase === "recovery_failed"),
			).toBe(true);
			await rtWarmB.stop();

			const emitWarmC = vi.fn();
			const cancelC = vi.fn();
			const rtWarmC = startMakerControlRuntime({
				environment: "production",
				leaderEpoch: 5,
				buildSha: "sha",
				current: () => true,
				emit: emitWarmC,
				store: {
					listMakerControls: vi.fn(async () => [{ ...warmRow }]),
					setObservation: vi.fn(async () => {}),
				},
				stateStore: {
					loadState: vi.fn(async () => []),
					listActiveForRecovery: vi.fn(async () => [warmConditionId]),
					upsertCondition: vi.fn(async () => {}),
					clearActiveForAccount: vi.fn(async () => {}),
					pruneExpired: vi.fn(async () => 0),
				},
				plannerDigest: "dig-v1",
				deriveConfigHash: () => "cfg-v1",
				resolveVenue: async () => null,
				ledger: {
					listMakerRecoveryPage: vi.fn(async () => [
						{
							client_order_id: "coid-warm",
							order_id: "ord-warm",
							status: "open",
							attributes: { condition_id: warmConditionId },
							created_at: new Date(),
							updated_at: new Date(),
						},
					]),
				} as never,
				executor: async () =>
					({ cancelOrderWithOutcome: cancelC, getOrder: vi.fn() }) as never,
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(cancelC).not.toHaveBeenCalled();
			expect(
				emitWarmC.mock.calls.some(([f]) => f.phase === "recovery_failed"),
			).toBe(true);
			await rtWarmC.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});
