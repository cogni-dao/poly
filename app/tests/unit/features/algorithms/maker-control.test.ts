import net from "node:net";
import {
	MAKER_OBSERVATION_TTL_MS,
	PolyAlgorithmSlateSchema,
} from "@cogni/poly-node-contracts";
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

	it("names a snapshot refused only by age as stale, and nothing else (bug.5291)", () => {
		let now = 1000;
		const fence = createMakerControlFence(() => now);
		expect(fence.staleOnly("account", 1)).toBe(false);
		fence.update("account", { enabled: true, revision: 1 });
		expect(fence.staleOnly("account", 1)).toBe(false);
		now = 6000;
		expect(fence.staleOnly("account", 1)).toBe(false);
		now = 6001;
		expect(fence.staleOnly("account", 1)).toBe(true);
		expect(fence.staleOnly("account", 2)).toBe(false);
		expect(fence.staleOnly("other", 1)).toBe(false);
		fence.update("account", { enabled: false, revision: 2 });
		now = 20_000;
		expect(fence.staleOnly("account", 2)).toBe(false);
	});

	it("Off at a revision stays Off at that revision however old the read (bug.5242)", () => {
		let now = 1000;
		const fence = createMakerControlFence(() => now);
		expect(fence.isOffAtRevision("account", 3)).toBe(false);
		fence.update("account", { enabled: false, revision: 3 });
		expect(fence.isOffAtRevision("account", 3)).toBe(true);
		expect(fence.isOff("account", 3)).toBe(true);
		now += 600_000;
		expect(fence.isOffAtRevision("account", 3)).toBe(true);
		// The age-limited predicate (stop confirmation, recovery sweep) is unchanged.
		expect(fence.isOff("account", 3)).toBe(false);
		expect(fence.isOffAtRevision("account", 4)).toBe(false);
		expect(fence.isOffAtRevision("other", 3)).toBe(false);
		fence.update("account", { enabled: true, revision: 4 });
		expect(fence.isOffAtRevision("account", 4)).toBe(false);
		expect(fence.isOffAtRevision("account", 3)).toBe(false);
		fence.clear();
		expect(fence.isOffAtRevision("account", 4)).toBe(false);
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
		expect(actions.applyCopySetup).toBeUndefined();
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
			.mockResolvedValueOnce([])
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
		expect(execute).toHaveBeenCalledTimes(4);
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
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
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
		expect(execute).toHaveBeenCalledTimes(3);
	});
});

describe("account algorithm writes refuse copy ids (task.1791071283)", () => {
	it("rejects every legacy poly.copy-mirror.* id on configure, enable and disable", async () => {
		const { PolyAccountAlgorithmsApplyInputSchema } = await import(
			"@cogni/poly-node-contracts"
		);
		const { LEGACY_COPY_MIRROR_ALGORITHM_IDS } = await import(
			"@/features/algorithms/contract"
		);
		const base = {
			billing_account_id: "acct",
			expected_revision: 1,
			idempotency_key: "k",
		};
		const payloads = [
			{ ...base, action: "configure", config: VALID_POLICY },
			{ ...base, action: "enable" },
			{ ...base, action: "disable" },
		];
		for (const payload of payloads) {
			expect(
				PolyAccountAlgorithmsApplyInputSchema.safeParse({
					...payload,
					algorithm_id: "poly.market-maker.two-sided",
				}).success,
			).toBe(true);
			for (const algorithmId of LEGACY_COPY_MIRROR_ALGORITHM_IDS) {
				expect(
					PolyAccountAlgorithmsApplyInputSchema.safeParse({
						...payload,
						algorithm_id: algorithmId,
					}).success,
				).toBe(false);
			}
		}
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
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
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
		expect(execute).toHaveBeenCalledTimes(3);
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
			.mockResolvedValueOnce([])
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
			.mockResolvedValueOnce([])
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
	it("configure applies while On, keeps enable's checks, and records the account as still On (bug.5306)", async () => {
		const { PgDialect } = await import("drizzle-orm/pg-core");
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const dialect = new PgDialect();
		const onRow = (patch: Record<string, unknown> = {}) => ({
			environment: "production",
			revision: 7,
			desired_enabled: 1,
			config: VALID_POLICY,
			risk_start: new Date("2026-12-10T00:00:00Z"),
			observed_revision: 7,
			stop_status: "ENABLED",
			observation_fresh: true,
			has_wallet_connection: true,
			...patch,
		});
		const configure = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "configure" as const,
			expected_revision: 7,
			idempotency_key: "k-on",
			config: VALID_POLICY,
		};
		const statements: string[] = [];
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([onRow()])
			.mockImplementation(
				async (q: Parameters<typeof dialect.sqlToQuery>[0]) => {
					const query = dialect.sqlToQuery(q);
					statements.push(`${query.sql} ${JSON.stringify(query.params)}`);
					return [];
				},
			);
		expect(
			await createAlgorithmApplyHandler("production")(
				{ execute } as never,
				configure,
				context,
			),
		).toEqual({ status: "ok", data: { revision: 8, status: "accepted" } });
		const update = statements.find((q) =>
			q.includes("update poly_algorithm_controls"),
		);
		// The handler never writes desired_enabled or enabled_revision on configure.
		expect(update).toBeDefined();
		expect(update).not.toContain("desired_enabled");
		expect(update).not.toContain("enabled_revision");
		const command = statements.find((q) =>
			q.includes("insert into poly_algorithm_commands"),
		);
		expect(command).toContain(
			'\\"after\\":{\\"enabled\\":true,\\"revision\\":8',
		);

		const refused = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([onRow({ has_wallet_connection: false })]);
		expect(
			await createAlgorithmApplyHandler("production")(
				{ execute: refused } as never,
				configure,
				context,
			),
		).toMatchObject({ status: "conflict", code: "wallet_connection_missing" });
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
					.mockResolvedValueOnce([])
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
				.mockResolvedValueOnce([])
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

describe("paper experiment control fence", () => {
	it("refuses configure when the enrolled grant or owner authority is unavailable", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{
					owner_user_id: "owner",
					environment: "preview",
					stop_policy: "continuous",
					stop_at: new Date(Date.now() + 60000),
					retired_at: null,
					reserved_action_key: null,
					assignment_id: null,
					active_connections: 1,
					valid_authority: false,
				},
			]);
		const result = await createAlgorithmApplyHandler("preview")(
			{ execute } as never,
			{
				billing_account_id: "account",
				algorithm_id: "poly.market-maker.two-sided",
				action: "configure",
				expected_revision: 0,
				idempotency_key: "key",
				config: VALID_POLICY,
			},
			{
				accountId: "account",
				principalId: "owner",
				access: { accessKind: "owner", grantId: null },
			},
		);
		expect(result).toMatchObject({
			status: "conflict",
			code: "paper_experiment_fenced",
		});
		expect(execute).toHaveBeenCalledTimes(2);
	});
	it("refuses delegated disable but records trusted safety stop as system", async () => {
		const { createAlgorithmApplyHandler, applySystemAlgorithmStop } =
			await import("@/features/capability-plane/algorithm-control-handler");
		const { COGNI_SYSTEM_PRINCIPAL_USER_ID } = await import(
			"@cogni/node-shared/constants"
		);
		const { PgDialect } = await import("drizzle-orm/pg-core");
		const enrollment = {
			owner_user_id: "owner",
			environment: "preview",
			stop_policy: "first_order",
			stop_at: new Date(0),
			retired_at: null,
			reserved_action_key: "order",
			assignment_id: "pin",
			active_connections: 0,
			valid_authority: false,
		};
		const input = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "disable" as const,
			expected_revision: 2,
			idempotency_key: "stop",
		};
		const delegated = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([enrollment]);
		expect(
			await createAlgorithmApplyHandler("preview")(
				{ execute: delegated } as never,
				input,
				{
					accountId: "account",
					principalId: "delegate",
					access: { accessKind: "agent", grantId: "grant" } as never,
				},
			),
		).toMatchObject({ status: "conflict", code: "paper_experiment_fenced" });
		const execute = vi
			.fn()
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([enrollment])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ revision: 2, desired_enabled: 1 }])
			.mockResolvedValue([]);
		expect(
			await applySystemAlgorithmStop({ execute } as never, input, "preview", {
				accountId: "account",
				systemPrincipalId: COGNI_SYSTEM_PRINCIPAL_USER_ID,
			}),
		).toMatchObject({ status: "ok" });
		const lastSql = execute.mock.calls.at(-1)?.[0];
		expect(new PgDialect().sqlToQuery(lastSql).params).toContain(
			COGNI_SYSTEM_PRINCIPAL_USER_ID,
		);
	});
	it("retires only a confirmed stopped owner run with no unresolved orders", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const input = {
			billing_account_id: "account",
			algorithm_id: "poly.market-maker.two-sided" as const,
			action: "disable" as const,
			expected_revision: 3,
			idempotency_key: "retire",
			retire: true,
		};
		const context = {
			accountId: "account",
			principalId: "owner",
			access: { accessKind: "owner" as const, grantId: null },
		};
		const enrolled = {
			owner_user_id: "owner",
			environment: "preview",
			retired_at: null,
		};
		const control = {
			revision: 3,
			desired_enabled: 0,
			observed_revision: 3,
			stop_status: "STOPPED",
		};
		const executeFor = (
			facts: { was_enabled: boolean; unresolved: boolean },
			stop = control,
		) =>
			vi
				.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([enrolled])
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([stop])
				.mockResolvedValueOnce([facts])
				.mockResolvedValueOnce([{ billing_account_id: "account" }])
				.mockResolvedValue([]);
		expect(
			await createAlgorithmApplyHandler("preview")(
				{
					execute: executeFor({ was_enabled: true, unresolved: false }),
				} as never,
				input,
				context,
			),
		).toEqual({ status: "ok", data: { revision: 3, status: "accepted" } });
		expect(
			await createAlgorithmApplyHandler("preview")(
				{
					execute: executeFor({ was_enabled: true, unresolved: true }),
				} as never,
				input,
				context,
			),
		).toMatchObject({
			status: "conflict",
			code: "paper_experiment_reconciliation_incomplete",
		});
		expect(
			await createAlgorithmApplyHandler("preview")(
				{
					execute: executeFor({ was_enabled: false, unresolved: false }),
				} as never,
				input,
				context,
			),
		).toMatchObject({
			status: "conflict",
			code: "paper_experiment_reconciliation_incomplete",
		});
		expect(
			await createAlgorithmApplyHandler("preview")(
				{
					execute: executeFor(
						{ was_enabled: true, unresolved: false },
						{ ...control, observed_revision: 2 },
					),
				} as never,
				input,
				context,
			),
		).toMatchObject({
			status: "conflict",
			code: "paper_experiment_stop_unconfirmed",
		});
	});
});

describe("maker recovery", () => {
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
	it("settles a prior-boot paper order at its saved fill in one pass; live and plain not_found stay unconfirmed (bug.5201)", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const lost = { issuedBoot: "0123456789ab", currentBoot: "ba9876543210" };
		const paperRow = {
			client_order_id: "p",
			order_id: "acct-0123456789ab-3",
			mode: "paper",
			executed_shares: 2,
			attributes: { size_usdc: 4.95, filled_size_usdc: 1.98 },
		};
		const run = async (
			mode: "paper" | "live",
			readResult: Record<string, unknown>,
		) => {
			const updateStatus = vi.fn();
			const report = vi.fn();
			const ok = await recoverMakerOrders({
				ledger: {
					listMakerRecoveryPage: vi
						.fn()
						.mockResolvedValue([{ ...paperRow, mode }]),
					updateStatus,
				} as never,
				billingAccountId: "account",
				mode,
				report,
				cancel: vi.fn(async () => readResult as never),
				read: vi.fn(async () => readResult as never),
			});
			const phases = report.mock.calls.map(([f]) => f.phase);
			return { ok, updateStatus, report, phases };
		};
		const settled = await run("paper", {
			status: "not_found",
			simulatorLost: lost,
		});
		expect(settled.ok).toBe(true);
		expect(settled.updateStatus).toHaveBeenCalledTimes(1);
		expect(settled.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				client_order_id: "p",
				status: "canceled",
				filled_size_usdc: 1.98,
				total_shares: 2,
				reason: "paper_simulator_lost",
				hot: true,
				final_order_observation: expect.objectContaining({
					source: "paper_simulator_lost",
					fill_evidence: "paper_order_receipt",
					issued_boot: lost.issuedBoot,
					current_boot: lost.currentBoot,
				}),
			}),
		);
		expect(settled.phases).toContain("terminal_simulator_lost");
		expect(settled.phases).not.toContain("read_unconfirmed");
		const incoherentRow = {
			...paperRow,
			attributes: { size_usdc: 4.95, filled_size_usdc: 1 },
			executed_shares: 0,
		};
		const incoherentUpdate = vi.fn();
		const incoherentReport = vi.fn();
		expect(
			await recoverMakerOrders({
				ledger: {
					listMakerRecoveryPage: vi.fn().mockResolvedValue([incoherentRow]),
					updateStatus: incoherentUpdate,
				} as never,
				billingAccountId: "account",
				mode: "paper",
				report: incoherentReport,
				cancel: vi.fn(
					async () => ({ status: "not_found", simulatorLost: lost }) as never,
				),
				read: vi.fn(
					async () => ({ status: "not_found", simulatorLost: lost }) as never,
				),
			}),
		).toBe(false);
		expect(incoherentUpdate).not.toHaveBeenCalled();
		expect(incoherentReport.mock.calls.map(([f]) => f.phase)).toContain(
			"read_unconfirmed",
		);
		for (const [mode, read] of [
			["live", { status: "not_found", simulatorLost: lost }],
			["paper", { status: "not_found" }],
		] as const) {
			const kept = await run(mode, read);
			expect(kept.ok).toBe(false);
			expect(kept.updateStatus).not.toHaveBeenCalled();
			expect(kept.phases).toContain("read_unconfirmed");
		}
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
	it("resolves matched orders missing associate_trades via trade history once absent from open orders", async () => {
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
					attributes: { condition_id: cond },
				},
			]),
			updateStatus,
		} as never;
		const pendingErr = Object.assign(new Error("has no associated trades"), {
			name: "FillAccountingPendingError",
			code: "fill_accounting_pending",
		});
		const readTrades = vi.fn().mockResolvedValue({
			orderId: "venue-c2",
			filledShares: 5,
			filledUsdc: 3.5,
			fillPrice: 0.7,
			tradeIds: ["t1"],
		});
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
				readTrades,
			}),
		).toBe(true);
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
		expect(updateStatus).not.toHaveBeenCalled();
	});
	it("resolves not_found orders using tradeHistoryZeroObservation only when not open", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const cond = `0x${"b".repeat(64)}`;
		const updateStatus = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi.fn().mockResolvedValue([
				{
					client_order_id: "c3",
					order_id: "venue-c3",
					mode: "live",
					created_at: new Date("2026-12-14T00:00:00Z"),
					updated_at: new Date("2026-12-14T00:00:00Z"),
					attributes: { condition_id: cond },
				},
			]),
			recordMakerCancelAck: vi.fn(),
			updateStatus,
		} as never;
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
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: vi.fn(async () => ({ status: "canceled" as const })),
				read: vi.fn(async () => ({ status: "not_found" as const })),
				listOpenOrders: vi.fn(async () => [{ orderId: "venue-c3" }]),
				readTrades,
			}),
		).toBe(true);
		expect(updateStatus).not.toHaveBeenCalled();

		expect(
			await recoverMakerOrders({
				ledger,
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
	it("settles a refused cancel with an unreadable order from trades, never while listed open", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const cond = `0x${"c".repeat(64)}`;
		const updateStatus = vi.fn();
		const report = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi.fn().mockResolvedValue([
				{
					client_order_id: "c4",
					order_id: "venue-c4",
					mode: "live",
					status: "canceled",
					created_at: new Date("2026-12-14T00:00:00Z"),
					updated_at: new Date("2026-12-14T00:00:00Z"),
					attributes: { condition_id: cond },
				},
			]),
			recordMakerCancelAck: vi.fn(),
			updateStatus,
		} as never;
		const readTrades = vi.fn().mockResolvedValue({
			orderId: "venue-c4",
			filledShares: 0,
			filledUsdc: 0,
			fillPrice: null,
			tradeIds: [],
		});
		const refused = vi.fn(async () => ({
			status: "not_canceled" as const,
			reason: "order can't be found - already canceled or matched",
		}));
		const unreadable = vi.fn(async () => {
			throw new Error(
				"PolymarketClobAdapter.getOrder: CLOB read failed (http_status=400)",
			);
		});
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report,
				cancel: refused,
				read: unreadable,
				strictOpenOrders: true,
				listOpenOrders: vi.fn(async () => [{ orderId: "venue-c4" }]),
				readTrades,
			}),
		).toBe(false);
		expect(updateStatus).not.toHaveBeenCalled();
		expect(report).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "read_unconfirmed",
				cancel_status: "not_canceled",
				cancel_reason_code: "not_found_or_matched",
				read_kind: "error",
				read_error_code: "http_4xx",
			}),
		);
		// Raw venue and error text never reaches logs.
		expect(JSON.stringify(report.mock.calls)).not.toMatch(
			/http_status=400|can't be found/,
		);
		expect(report).toHaveBeenCalledWith({
			phase: "recovery_pass",
			outcome: "incomplete",
			rows: 1,
			unresolved: 1,
		});

		// An outage or rate limit never settles, even with an empty list.
		for (const status of [429, 503]) {
			expect(
				await recoverMakerOrders({
					ledger,
					billingAccountId: "acct",
					mode: "live",
					report: vi.fn(),
					cancel: refused,
					read: vi.fn(async () => {
						throw new Error(
							`PolymarketClobAdapter.getOrder: CLOB read failed (http_status=${status})`,
						);
					}),
					strictOpenOrders: true,
					listOpenOrders: vi.fn(async () => []),
					readTrades,
				}),
			).toBe(false);
		}
		// A degraded (non-strict) open-order list never settles either.
		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: refused,
				read: unreadable,
				listOpenOrders: vi.fn(async () => []),
				readTrades,
			}),
		).toBe(false);
		expect(updateStatus).not.toHaveBeenCalled();

		expect(
			await recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: refused,
				read: unreadable,
				strictOpenOrders: true,
				listOpenOrders: vi.fn(async () => []),
				readTrades,
			}),
		).toBe(true);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "venue-c4",
				status: "canceled",
				filled_size_usdc: 0,
			}),
		);
	});

	// bug.5262: a refused cancel plus a read that keeps failing with a non-4xx error
	// is a retry, then a recorded end state; same code on every environment.
	describe("bounded recovery of an unreadable order (bug.5262)", () => {
		const cond = `0x${"d".repeat(64)}`;
		const setup = async (
			orderId: string,
			open: () => Array<{ orderId: string }>,
		) => {
			const { recoverMakerOrders, RECOVERY_UNREADABLE_PASSES } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const ctl = { cancelRefused: true };
			const updateStatus = vi.fn();
			const report = vi.fn();
			const ledger = {
				listMakerRecoveryPage: vi.fn().mockResolvedValue([
					{
						client_order_id: `c-${orderId}`,
						order_id: orderId,
						mode: "live",
						status: "canceled",
						created_at: new Date("2026-12-14T00:00:00Z"),
						updated_at: new Date("2026-12-14T00:00:00Z"),
						attributes: { condition_id: cond },
					},
				]),
				recordMakerCancelAck: vi.fn(),
				updateStatus,
			} as never;
			const pass = () =>
				recoverMakerOrders({
					ledger,
					billingAccountId: "acct-5262",
					mode: "live",
					report,
					cancel: vi.fn(async () =>
						ctl.cancelRefused
							? {
									status: "not_canceled" as const,
									reason: "order can't be found - already canceled or matched",
								}
							: { status: "canceled" as const },
					),
					read: vi.fn(async () => {
						throw new Error(
							"PolymarketClobAdapter.getOrder: CLOB read failed (http_status=503)",
						);
					}),
					strictOpenOrders: true,
					listOpenOrders: vi.fn(async () => open()),
					readTrades: vi.fn().mockResolvedValue({
						orderId,
						filledShares: 0,
						filledUsdc: 0,
						fillPrice: null,
						tradeIds: [],
					}),
				});
			return { pass, updateStatus, report, ctl, N: RECOVERY_UNREADABLE_PASSES };
		};

		it("keeps retrying nine passes, then settles an order the venue no longer holds", async () => {
			const h = await setup("venue-5262-a", () => []);
			for (let i = 1; i < h.N; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(h.report).not.toHaveBeenCalledWith(
				expect.objectContaining({ phase: "maker_recovery_blocked" }),
			);
			expect(await h.pass()).toBe(true);
			expect(h.updateStatus).toHaveBeenCalledWith(
				expect.objectContaining({
					order_id: "venue-5262-a",
					status: "canceled",
					filled_size_usdc: 0,
				}),
			);
		});

		it("records a block, never a settlement, while the venue still lists the order open", async () => {
			const h = await setup("venue-5262-b", () => [
				{ orderId: "venue-5262-b" },
			]);
			for (let i = 1; i <= h.N * 2; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			const blocked = h.report.mock.calls
				.map(([f]) => f)
				.filter((f) => f.phase === "maker_recovery_blocked");
			expect(blocked).toEqual([
				expect.objectContaining({
					state: "blocked_open_or_unreadable",
					unreadable_passes: h.N,
				}),
				expect.objectContaining({ unreadable_passes: h.N * 2 }),
			]);
		});

		it("counts a live run through alternating refusal kinds, as #689 does", async () => {
			const h = await setup("venue-5262-alt", () => []);
			let n = 0;
			const { recoverMakerOrders } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const ledger = {
				listMakerRecoveryPage: vi.fn().mockResolvedValue([
					{
						client_order_id: "c-alt",
						order_id: "venue-5262-alt",
						mode: "live",
						status: "canceled",
						created_at: new Date("2026-12-14T00:00:00Z"),
						updated_at: new Date("2026-12-14T00:00:00Z"),
						attributes: { condition_id: `0x${"d".repeat(64)}` },
					},
				]),
				recordMakerCancelAck: vi.fn(),
				updateStatus: h.updateStatus,
			} as never;
			const pass = () =>
				recoverMakerOrders({
					ledger,
					billingAccountId: "acct-5262-alt",
					mode: "live",
					report: vi.fn(),
					cancel: vi.fn(async () =>
						++n % 2
							? { status: "not_canceled" as const, reason: "matched" }
							: { status: "not_found" as const },
					),
					read: vi.fn(async () => {
						throw new Error("CLOB read failed (http_status=503)");
					}),
					strictOpenOrders: true,
					listOpenOrders: vi.fn(async () => []),
					readTrades: vi.fn().mockResolvedValue({
						orderId: "venue-5262-alt",
						filledShares: 0,
						filledUsdc: 0,
						fillPrice: null,
						tradeIds: [],
					}),
				});
			for (let i = 1; i < h.N; i++) expect(await pass()).toBe(false);
			expect(await pass()).toBe(true);
		});

		it("starts the count over when a pass is not a counted pass (the cancel is acknowledged)", async () => {
			const h = await setup("venue-5262-c", () => []);
			for (let i = 1; i < h.N; i++) expect(await h.pass()).toBe(false);
			// One pass where the venue acknowledges the cancel: not counted, count resets.
			h.ctl.cancelRefused = false;
			await h.pass();
			h.ctl.cancelRefused = true;
			// Without the reset the next pass would be the tenth and settle.
			for (let i = 1; i < h.N; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(await h.pass()).toBe(true);
		});
	});

	describe("paper order whose read stays unavailable (bug.5262 part 2)", () => {
		const setup = async (
			orderId: string,
			opts: {
				attributes?: Record<string, unknown>;
				executedShares?: number;
				cancel?: () => Promise<unknown>;
				read?: () => Promise<unknown>;
				recordMakerRecovery?: ReturnType<typeof vi.fn>;
			} = {},
		) => {
			const { recoverMakerOrders, RECOVERY_UNREADABLE_PASSES } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const updateStatus = vi.fn();
			const report = vi.fn();
			const recordMakerRecovery =
				opts.recordMakerRecovery ?? vi.fn().mockResolvedValue(undefined);
			const ledger = {
				listMakerRecoveryPage: vi.fn().mockResolvedValue([
					{
						client_order_id: `c-${orderId}`,
						order_id: orderId,
						mode: "paper",
						status: "open",
						executed_shares: opts.executedShares ?? 0,
						created_at: new Date("2026-12-14T00:00:00Z"),
						updated_at: new Date("2026-12-14T00:00:00Z"),
						attributes: opts.attributes ?? {},
					},
				]),
				recordMakerCancelAck: vi.fn(),
				recordMakerRecovery,
				updateStatus,
			} as never;
			const pass = () =>
				recoverMakerOrders({
					ledger,
					billingAccountId: "acct-5262-paper",
					mode: "paper",
					report,
					cancel: vi.fn(
						opts.cancel ?? (async () => ({ status: "not_found" as const })),
					) as never,
					read: vi.fn(
						opts.read ??
							(async () => {
								throw new Error(
									"paper sidecar get-order failed: 422 unprocessable",
								);
							}),
					) as never,
				});
			return {
				pass,
				updateStatus,
				report,
				recordMakerRecovery,
				N: RECOVERY_UNREADABLE_PASSES,
			};
		};

		it("stays incomplete for nine passes, then settles from the saved fill as read_unavailable", async () => {
			const h = await setup("paper-5262-a", {
				attributes: { filled_size_usdc: 2.5 },
				executedShares: 5,
			});
			for (let i = 1; i < h.N; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(await h.pass()).toBe(true);
			expect(h.updateStatus).toHaveBeenCalledTimes(1);
			expect(h.updateStatus).toHaveBeenCalledWith(
				expect.objectContaining({
					order_id: "paper-5262-a",
					status: "canceled",
					filled_size_usdc: 2.5,
					total_shares: 5,
					reason: "paper_read_unavailable",
					final_order_observation: expect.objectContaining({
						source: "read_unavailable",
						fill_evidence: "paper_order_receipt",
						filled_size_usdc: 2.5,
						unreadable_passes: h.N,
					}),
				}),
			);
			expect(h.report).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "terminal_read_unavailable",
					unreadable_passes: h.N,
				}),
			);
		});

		it("settles a zero-fill paper order at zero", async () => {
			const h = await setup("paper-5262-zero");
			for (let i = 1; i < h.N; i++) await h.pass();
			expect(await h.pass()).toBe(true);
			expect(h.updateStatus).toHaveBeenCalledWith(
				expect.objectContaining({
					status: "canceled",
					filled_size_usdc: 0,
					final_order_observation: expect.objectContaining({
						source: "read_unavailable",
						filled_size_usdc: 0,
					}),
				}),
			);
		});

		it("never settles a cancel refused as matched; it records the block on the row instead", async () => {
			const h = await setup("paper-5262-matched", {
				cancel: async () => ({
					status: "not_canceled" as const,
					reason: "order can't be found - already canceled or matched",
				}),
			});
			for (let i = 1; i <= h.N * 2; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(h.recordMakerRecovery).toHaveBeenCalledTimes(2);
			expect(h.recordMakerRecovery).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({
					billingAccountId: "acct-5262-paper",
					mode: "paper",
					orderId: "paper-5262-matched",
					recovery: expect.objectContaining({
						state: "blocked_open_or_unreadable",
						attempts: h.N,
						last_error_code: "other",
						first_unresolved_at: expect.any(String),
					}),
				}),
			);
			expect(h.recordMakerRecovery).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({
					recovery: expect.objectContaining({ attempts: h.N * 2 }),
				}),
			);
		});

		it("a failed block write does not change what the pass decides", async () => {
			const h = await setup("paper-5262-write", {
				cancel: async () => ({
					status: "not_canceled" as const,
					reason: "matched",
				}),
				recordMakerRecovery: vi.fn().mockRejectedValue(new Error("db down")),
			});
			for (let i = 1; i <= h.N; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
		});

		it("starts the count over when the read answers", async () => {
			let reads = 0;
			const h = await setup("paper-5262-reset", {
				read: async () => {
					reads++;
					if (reads === 5)
						return {
							found: {
								order_id: "paper-5262-reset",
								status: "pending",
								filled_size_usdc: 0,
							},
						};
					throw new Error("paper sidecar get-order failed: 422");
				},
			});
			for (let i = 1; i <= 8; i++) await h.pass();
			// Passes 6..8 are the first three counted passes after the answer; two
			// more would settle only if the count had survived the answer.
			for (let i = 1; i <= h.N - 4; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
		});

		it("restarts the run when the cancel answer changes from refused to not found", async () => {
			let calls = 0;
			const h = await setup("paper-5262-flip", {
				cancel: async () =>
					++calls <= 9
						? { status: "not_canceled" as const, reason: "matched" }
						: { status: "not_found" as const },
			});
			// Nine refusals, then not_found: the tenth pass is only the first of its kind.
			for (let i = 1; i <= 10; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			for (let i = 1; i < h.N - 1; i++) expect(await h.pass()).toBe(false);
			expect(await h.pass()).toBe(true);
			expect(h.updateStatus).toHaveBeenCalledTimes(1);
		});

		it("never counts a pass whose fill accounting is still pending", async () => {
			const h = await setup("paper-5262-pending", {
				read: async () => {
					throw Object.assign(new Error("fill accounting pending"), {
						code: "fill_accounting_pending",
					});
				},
			});
			for (let i = 1; i <= h.N * 2; i++) await h.pass();
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(h.recordMakerRecovery).not.toHaveBeenCalled();
		});

		it("leaves an incoherent saved fill unresolved instead of guessing", async () => {
			const h = await setup("paper-5262-incoherent", {
				attributes: { filled_size_usdc: 2.5 },
				executedShares: 0,
			});
			for (let i = 1; i <= h.N; i++) expect(await h.pass()).toBe(false);
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(h.recordMakerRecovery).toHaveBeenCalledTimes(1);
		});
	});

	it("settles a venue-cleared order (refused as gone, read pending, zero matched) from trades (bug.5233)", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const cond = `0x${"d".repeat(64)}`;
		const updateStatus = vi.fn();
		const ledger = {
			listMakerRecoveryPage: vi.fn().mockResolvedValue([
				{
					client_order_id: "c5",
					order_id: "venue-c5",
					mode: "live",
					status: "open",
					created_at: new Date("2026-12-20T06:10:30Z"),
					// The reconciler touches the row every tick: never settled quiet.
					updated_at: new Date(),
					attributes: { condition_id: cond },
				},
			]),
			recordMakerCancelAck: vi.fn(),
			updateStatus,
		} as never;
		const refused = vi.fn(async () => ({
			status: "not_canceled" as const,
			reason: "order can't be found - already canceled or matched",
		}));
		const pendingRead = (matched: boolean) =>
			vi.fn(async () => ({
				found: {
					order_id: "venue-c5",
					client_order_id: "c5",
					status: "pending" as const,
					filled_size_usdc: matched ? 1.2 : 0,
					...(matched ? { total_shares: 2.5, fill_price: 0.48 } : {}),
					submitted_at: "2026-12-20T06:10:30Z",
				},
			}));
		const zeroTrades = vi.fn().mockResolvedValue({
			orderId: "venue-c5",
			filledShares: 0,
			filledUsdc: 0,
			fillPrice: null,
			tradeIds: [],
		});
		const run = (over: Record<string, unknown>) =>
			recoverMakerOrders({
				ledger,
				billingAccountId: "acct",
				mode: "live",
				report: vi.fn(),
				cancel: refused,
				read: pendingRead(false),
				strictOpenOrders: true,
				listOpenOrders: vi.fn(async () => []),
				readTrades: zeroTrades,
				...over,
			} as never);

		// Still on the venue's open-order list: never settles.
		expect(
			await run({
				listOpenOrders: vi.fn(async () => [{ orderId: "venue-c5" }]),
			}),
		).toBe(false);
		// A degraded (non-strict) open-order list never settles.
		expect(await run({ strictOpenOrders: undefined })).toBe(false);
		// Matched shares with no indexed trades yet never settle as zero-fill.
		expect(await run({ read: pendingRead(true) })).toBe(false);
		expect(updateStatus).not.toHaveBeenCalled();

		expect(await run({})).toBe(true);
		expect(updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				order_id: "venue-c5",
				status: "canceled",
				filled_size_usdc: 0,
			}),
		);
		expect(zeroTrades).toHaveBeenCalledWith("venue-c5", {
			market: cond,
			afterSec: Math.floor(Date.parse("2026-12-20T06:10:30Z") / 1000) - 60,
		});
	});

	it("ends a thrown recovery pass in one coded terminal event", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const base = {
			billingAccountId: "acct",
			mode: "live" as const,
			cancel: vi.fn(),
			read: vi.fn(),
		};
		const cases: Array<[unknown, string]> = [
			[{}, "maker_recovery_unavailable"],
			[
				{
					listMakerRecoveryPage: vi.fn(async () => {
						throw new Error("pg: statement timeout on recovery page");
					}),
				},
				"timeout",
			],
		];
		for (const [ledger, code] of cases) {
			const report = vi.fn();
			await expect(
				recoverMakerOrders({ ...base, ledger: ledger as never, report }),
			).rejects.toThrow();
			const terminal = report.mock.calls.filter(
				([f]) => (f as { phase?: string }).phase === "recovery_pass",
			);
			expect(terminal).toEqual([
				[
					{
						phase: "recovery_pass",
						outcome: "error",
						rows: 0,
						unresolved: 0,
						error_code: code,
					},
				],
			]);
			expect(JSON.stringify(report.mock.calls)).not.toMatch(/statement/);
		}

		// A full page with no cursor throws after counting its rows, once.
		const report = vi.fn();
		const rows = Array.from({ length: 100 }, (_, i) => ({
			client_order_id: i === 99 ? "" : `c${i}`,
			order_id: null,
		}));
		await expect(
			recoverMakerOrders({
				...base,
				ledger: {
					listMakerRecoveryPage: vi.fn(async () => rows),
				} as never,
				report,
			}),
		).rejects.toThrow("maker_recovery_cursor_missing");
		expect(
			report.mock.calls.filter(
				([f]) => (f as { phase?: string }).phase === "recovery_pass",
			),
		).toEqual([
			[
				{
					phase: "recovery_pass",
					outcome: "error",
					rows: 100,
					unresolved: 100,
					error_code: "maker_recovery_cursor_missing",
				},
			],
		]);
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
			const { MAKER_HEARTBEAT_INTERVAL_MS } = await import(
				"@cogni/poly-node-contracts"
			);
			expect(MAKER_HEARTBEAT_INTERVAL_MS).toBe(10_000);
			await vi.advanceTimersByTimeAsync(0);
			expect(
				observations.filter((o) => o.stopStatus === "ENABLED"),
			).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(5000);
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
	it("writes every due enabled heartbeat in one statement and retries a failed batch (task.1791071193)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const mk = (billingAccountId: string) => ({
			billingAccountId,
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 2,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		});
		const rows = [mk("acct-a"), mk("acct-b"), mk("acct-c")];
		const emit = vi.fn();
		const setObservation = vi.fn(async () => {});
		const setObservations = vi
			.fn()
			.mockRejectedValueOnce(new Error("unavailable"))
			.mockResolvedValue(undefined);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit,
			store: {
				listMakerControls: vi.fn(async () => rows.map((r) => ({ ...r }))),
				setObservation,
				setObservations,
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => ({}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(2500);
			// First batch failed for all three accounts; each emits its own failure.
			expect(setObservations).toHaveBeenCalledTimes(1);
			expect(
				emit.mock.calls.filter(
					([fields]) => fields?.phase === "observation_failed",
				),
			).toHaveLength(3);
			await vi.advanceTimersByTimeAsync(3000);
			// The retry is one statement holding all three accounts, never three.
			expect(setObservations.mock.calls.length).toBeGreaterThanOrEqual(2);
			const batch = setObservations.mock.calls[1]?.[0] as {
				key: { billingAccountId: string };
				observation: { stopStatus: string; observedRevision: number };
			}[];
			expect(batch.map((i) => i.key.billingAccountId).sort()).toEqual([
				"acct-a",
				"acct-b",
				"acct-c",
			]);
			expect(batch.every((i) => i.observation.stopStatus === "ENABLED")).toBe(
				true,
			);
			expect(
				setObservation.mock.calls.filter(
					([, value]) =>
						(value as { stopStatus: string }).stopStatus === "ENABLED",
				),
			).toHaveLength(0);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it("stops batching heartbeats for an account once its control is disabled at a newer revision (task.1791071193)", async () => {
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
		const setObservations = vi.fn(async () => {});
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [{ ...row }]),
				setObservation: vi.fn(async () => {}),
				setObservations,
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => ({}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(1500);
			const before = setObservations.mock.calls.length;
			row.desiredEnabled = false;
			row.revision = 3;
			row.updatedAt = new Date();
			await vi.advanceTimersByTimeAsync(6000);
			const enabledAfter = setObservations.mock.calls
				.slice(before)
				.flatMap(
					([items]) => items as { observation: { observedRevision: number } }[],
				)
				.filter((i) => i.observation.observedRevision === 3);
			expect(enabledAfter).toHaveLength(0);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});
	it("a failed control read leaves a disabled revision Off for the journal but stale for the stop path (bug.5242)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 3,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		let failing = false;
		const listMakerControls = vi.fn(async () => {
			if (failing) throw new Error("read failed");
			return [{ ...row }];
		});
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls,
				setObservation: vi.fn(async () => {}),
				setObservations: vi.fn(async () => {}),
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => ({}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(1500);
			expect(runtime.isOffAtRevision("acct", 3)).toBe(true);
			failing = true;
			const readsBeforeOutage = listMakerControls.mock.calls.length;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(listMakerControls.mock.calls.length).toBeGreaterThan(
				readsBeforeOutage + 5,
			);
			expect(runtime.isOffAtRevision("acct", 3)).toBe(true);
			expect(runtime.isOff("acct", 3)).toBe(false);
			expect(runtime.isOffAtRevision("acct", 4)).toBe(false);
			expect(runtime.isOffAtRevision("other", 3)).toBe(false);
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
	it("tags a dispatch refused by a stale control read, and only that one (bug.5291)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 2,
			config: { ...VALID_POLICY, maxMarkets: 2 },
			riskStart: new Date(1000),
			updatedAt: new Date(),
		};
		let readsFail = false;
		const executor = {
			placeIntent: vi.fn(async (_i: unknown, fence: () => boolean) => {
				if (!fence())
					throw Object.assign(new Error("fenced"), {
						name: "PolyTradeExecutorError",
					});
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
				listMakerControls: vi.fn(async () => {
					if (readsFail) throw new Error("db down");
					return [{ ...row }];
				}),
				setObservation: vi.fn(async () => {}),
			},
			ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
			executor: async () => executor as never,
		});
		runtime.setObserver(async () => ({
			enable: async () => {},
			disable: async () => {},
			stop: async () => {},
		}));
		try {
			await vi.advanceTimersByTimeAsync(2000);
			expect(runtime.capture("acct")).not.toBeNull();
			expect(runtime.controlStale("acct")).toBe(false);
			readsFail = true;
			await vi.advanceTimersByTimeAsync(7000);
			// Older than 5 s, inside the 30 s grace: the fence refuses on age only.
			expect(runtime.capture("acct")).toBeNull();
			expect(runtime.controlStale("acct")).toBe(true);
			expect(runtime.controlStale("acct", 2)).toBe(true);
			expect(runtime.controlStale("acct", 3)).toBe(false);
			expect(runtime.controlStale("other")).toBe(false);
			const stale = await runtime
				.place("acct", executor as never, {} as never)
				.catch((error: unknown) => error as { fenceCause?: string });
			expect(stale).toMatchObject({ fenceCause: "control_stale" });
			// A refusal by the caller's own fence, with the read fresh, is not tagged.
			readsFail = false;
			await vi.advanceTimersByTimeAsync(1500);
			expect(runtime.controlStale("acct")).toBe(false);
			const own = await runtime
				.place("acct", executor as never, {} as never, () => false)
				.catch((error: unknown) => error as { fenceCause?: string });
			expect((own as { fenceCause?: string }).fenceCause).toBeUndefined();
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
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
	describe("a configure while On replaces the observer, so the new one restores (bug.5306)", () => {
		// Grounding: maker-restore-in-play, poly-algorithm-contract. The restore read runs
		// only at observer boot, so every revision change while On must boot a new observer;
		// an Off then On keeps the warm one. Each row runs across passes, including the
		// stop's .finally re-entry of reconcile().
		const setup = async (
			opts: {
				enableGate?: () => Promise<void>;
				failRead?: () => boolean;
				bootGate?: () => Promise<void>;
				onAt?: number;
			} = {},
		) => {
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const row = {
				billingAccountId: "acct",
				environment: "candidate-a",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: opts.onAt !== undefined,
				revision: opts.onAt ?? 1,
				enabledRevision: (opts.onAt ?? null) as number | null,
				config: { ...VALID_POLICY, maxMarkets: 2 },
				riskStart: new Date(1000),
				updatedAt: new Date(),
			};
			const events: string[] = [];
			const runtime = startMakerControlRuntime({
				environment: "candidate-a",
				leaderEpoch: 1,
				buildSha: "sha",
				current: () => true,
				emit: vi.fn(),
				store: {
					listMakerControls: vi.fn(async () => {
						if (opts.failRead?.())
							throw Object.assign(new Error("timeout"), { code: "57014" });
						return [{ ...row }];
					}),
					setObservation: vi.fn(async () => {}),
				},
				ledger: { listMakerRecoveryPage: vi.fn(async () => []) } as never,
				executor: async () =>
					({
						placeIntent: vi.fn(),
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});
			runtime.setObserver(async (control) => {
				events.push(`boot:r${control.revision}`);
				await opts.bootGate?.();
				return {
					enable: async () => {
						events.push(`enable:r${control.revision}`);
						await opts.enableGate?.();
					},
					disable: async () => {
						events.push(`disable:r${control.revision}`);
					},
					suspend: async () => {
						events.push(`suspend:r${control.revision}`);
					},
					stop: async () => {
						events.push(`stop:r${control.revision}`);
					},
				};
			});
			const on = async (revision: number) => {
				row.desiredEnabled = true;
				row.revision = revision;
				row.enabledRevision = revision;
				await vi.advanceTimersByTimeAsync(1000);
			};
			return { runtime, row, events, on };
		};
		const afterFirstEnable = ["boot:r1", "enable:r1"];

		it("a configure that re-sends the same policy boots a new observer and enables on it", async () => {
			vi.useFakeTimers();
			const { runtime, row, events, on } = await setup();
			try {
				await vi.advanceTimersByTimeAsync(0);
				await on(2);
				expect(events).toEqual(afterFirstEnable);
				row.revision = 3; // configure while On; policy and enabled_revision unchanged
				await vi.advanceTimersByTimeAsync(5000);
				expect(events).toEqual([
					...afterFirstEnable,
					"disable:r1",
					"stop:r1",
					"boot:r3",
					"enable:r3",
				]);
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		});

		it("a policy changed and back before the next poll also boots a new observer", async () => {
			vi.useFakeTimers();
			const { runtime, row, events, on } = await setup();
			try {
				await vi.advanceTimersByTimeAsync(0);
				await on(2);
				// Two configures between polls: the runtime only sees revision 4 with the
				// original policy.
				row.revision = 4;
				await vi.advanceTimersByTimeAsync(5000);
				expect(events).toEqual([
					...afterFirstEnable,
					"disable:r1",
					"stop:r1",
					"boot:r4",
					"enable:r4",
				]);
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		});

		it("a configure during a stale-read suspension boots a new observer when reads resume", async () => {
			vi.useFakeTimers();
			let failing = false;
			const { runtime, row, events, on } = await setup({
				failRead: () => failing,
			});
			try {
				await vi.advanceTimersByTimeAsync(0);
				await on(2);
				failing = true;
				await vi.advanceTimersByTimeAsync(40_000);
				expect(events).toContain("suspend:r1");
				row.revision = 3; // the configure lands while reads fail
				failing = false;
				await vi.advanceTimersByTimeAsync(5000);
				const tail = events.slice(events.indexOf("suspend:r1") + 1);
				expect(tail).toEqual(["stop:r1", "boot:r3", "enable:r3"]);
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		});

		it("a configure landing while an enable is in flight boots a new observer", async () => {
			vi.useFakeTimers();
			let release: () => void = () => {};
			let gated = true;
			const { runtime, row, events, on } = await setup({
				enableGate: () =>
					gated
						? new Promise<void>((resolve) => {
								release = () => {
									gated = false;
									resolve();
								};
							})
						: Promise.resolve(),
			});
			try {
				await vi.advanceTimersByTimeAsync(0);
				await on(2);
				expect(events).toEqual(afterFirstEnable);
				row.revision = 3; // configure while the enable at revision 2 is pending
				await vi.advanceTimersByTimeAsync(1000);
				release();
				await vi.advanceTimersByTimeAsync(5000);
				expect(events).toEqual([
					...afterFirstEnable,
					"disable:r1",
					"stop:r1",
					"boot:r3",
					"enable:r3",
				]);
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		});

		it("a configure after an observer's boot began and before its first enable boots a new observer", async () => {
			vi.useFakeTimers();
			let release: () => void = () => {};
			let gated = true;
			const { runtime, row, events } = await setup({
				onAt: 2,
				bootGate: () =>
					gated
						? new Promise<void>((resolve) => {
								release = () => {
									gated = false;
									resolve();
								};
							})
						: Promise.resolve(),
			});
			try {
				// The account is On at revision 2 when the observer starts booting.
				await vi.advanceTimersByTimeAsync(0);
				expect(events).toEqual(["boot:r2"]);
				row.revision = 3; // configure while On, before the observer registers
				await vi.advanceTimersByTimeAsync(1000);
				release();
				await vi.advanceTimersByTimeAsync(5000);
				expect(events).toEqual(["boot:r2", "stop:r2", "boot:r3", "enable:r3"]);
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		});

		it("an Off then On keeps the warm observer (fresh enable restores nothing)", async () => {
			vi.useFakeTimers();
			const { runtime, row, events, on } = await setup();
			try {
				await vi.advanceTimersByTimeAsync(0);
				await on(2);
				row.desiredEnabled = false;
				row.revision = 3;
				row.enabledRevision = null;
				await vi.advanceTimersByTimeAsync(1000);
				await on(4);
				expect(events).toEqual([
					...afterFirstEnable,
					"disable:r1",
					"enable:r1",
				]);
			} finally {
				await runtime.stop();
				vi.useRealTimers();
			}
		});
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
					correlation_id: "correlation",
					carry: () => ({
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
						runFacts: null,
					}),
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
	it("lists only the algorithm controls and never reads stored copy targets (task.1791071283)", async () => {
		const { algorithmInventoryHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const execute = vi.fn().mockResolvedValueOnce([]);
		const result = await algorithmInventoryHandler("candidate-a")(
			{ execute } as never,
			{},
			"acct",
		);
		expect(result.algorithms).toEqual([]);
		expect(result.complete).toBe(true);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute.mock.calls[0]?.[0]).toBeDefined();
		expect(JSON.stringify(execute.mock.calls[0]?.[0])).not.toContain(
			"poly_copy_trade_targets",
		);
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
			const result = await algorithmInventoryHandler("candidate-a")(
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
			const result = await algorithmInventoryHandler("candidate-a")(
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
				plannerDigest: null,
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
		const result = await algorithmInventoryHandler("candidate-a")(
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
			plannerDigest: null,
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
			algorithmInventoryHandler("candidate-a")(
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
	it("waits for the boot sweep and retains nothing: every identified owned order on a restored market is cancelled (bug.5306)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const id = `0x${"1".repeat(64)}`,
			billingAccountId = "acct",
			environment = "candidate-a",
			orderId = "old";
		const control = {
			billingAccountId,
			environment,
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const retained = new Map([[id, new Map()]]);
		const enable = vi.fn(async () => {}),
			disable = vi.fn(async () => {}),
			cancel = vi.fn(async () => {
				listed = false;
				return { status: "canceled" };
			});
		let listed = true;
		const rt = startMakerControlRuntime({
			current: () => true,
			environment,
			leaderEpoch: 1,
			buildSha: "new",
			emit: vi.fn(),
			store: {
				listMakerControls: async () => [{ ...control }],
				setObservation: vi.fn(),
			},
			ledger: {
				listMakerRecoveryPage: async ({ mode }: { mode: string }) =>
					mode === "live"
						? [
								{
									target_id: marketMakerTargetId(id),
									billing_account_id: billingAccountId,
									mode,
									status: "open",
									order_id: orderId,
									created_at: new Date(),
									client_order_id: "coid",
									attributes: {
										market_id: `prediction-market:polymarket:${id}`,
										condition_id: id,
										token_id: "1001",
										side: "BUY",
										size_usdc: 2.35,
										limit_price: 0.47,
									},
								},
							]
						: [],
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			resolveVenue: async () => "live",
			readVenue: async () => ({
				orders: listed
					? [
							{
								orderId,
								conditionId: id,
								tokenId: "1001",
								price: "0.47",
								side: "BUY",
								originalSize: "5",
								matchedSize: "0",
							},
						]
					: [],
			}),
			executor: async () =>
				({
					cancelOrderWithOutcome: cancel,
					getOrder: async () => ({
						found: {
							order_id: orderId,
							status: "canceled",
							filled_size_usdc: 0,
						},
					}),
				}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(500);
			expect(cancel).not.toHaveBeenCalled();
			rt.setObserver(async () => ({
				enable,
				disable,
				stop: vi.fn(async () => {}),
				recovery: { revision: 1, venue: "live", markets: () => retained },
			}));
			await vi.advanceTimersByTimeAsync(3000);
			// Nothing is retained: the order is cancelled, and execution starts only
			// on the pass after the venue no longer lists it.
			expect(retained.get(id)?.size).toBe(0);
			expect(cancel).toHaveBeenCalledWith(orderId);
			expect(enable).toHaveBeenCalledOnce();
			control.desiredEnabled = false;
			control.revision++;
			await vi.advanceTimersByTimeAsync(1500);
			expect(disable).toHaveBeenCalledOnce();
		} finally {
			await rt.stop();
			vi.useRealTimers();
		}
	});
	it("a listed order the ledger does not hold on a restored market is never cancelled and blocks the first placement (bug.5165, bug.5306)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const id = `0x${"1".repeat(64)}`,
			billingAccountId = "acct",
			environment = "candidate-a";
		const control = {
			billingAccountId,
			environment,
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const enable = vi.fn(async () => {}),
			cancel = vi.fn(async () => ({ status: "canceled" }));
		const rt = startMakerControlRuntime({
			current: () => true,
			environment,
			leaderEpoch: 1,
			buildSha: "new",
			emit: vi.fn(),
			store: {
				listMakerControls: async () => [{ ...control }],
				setObservation: vi.fn(),
			},
			ledger: {
				listMakerRecoveryPage: async () => [],
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			resolveVenue: async () => "live",
			readVenue: async () => ({
				orders: [
					{
						orderId: "unknown",
						conditionId: id,
						tokenId: "1001",
						price: "0.47",
						side: "BUY",
						originalSize: "5",
						matchedSize: "0",
					},
				],
			}),
			executor: async () => ({ cancelOrderWithOutcome: cancel }) as never,
		});
		try {
			rt.setObserver(async () => ({
				enable,
				disable: vi.fn(async () => {}),
				stop: vi.fn(async () => {}),
				recovery: {
					revision: 1,
					venue: "live",
					markets: () => new Map([[id, new Map()]]),
				},
			}));
			await vi.advanceTimersByTimeAsync(5000);
			expect(cancel).not.toHaveBeenCalled();
			expect(enable).not.toHaveBeenCalled();
		} finally {
			await rt.stop();
			vi.useRealTimers();
		}
	});
	it("a failed enable aborts without disabling, and the next enable runs the sweep again (bug.5280)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const id = `0x${"1".repeat(64)}`,
			billingAccountId = "acct",
			environment = "candidate-a",
			orderId = "old";
		const control = {
			billingAccountId,
			environment,
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const retained = new Map([[id, new Map()]]);
		const enable = vi
				.fn(async () => {})
				.mockRejectedValueOnce(new Error("maker_recovery_stale")),
			disable = vi.fn(async () => {}),
			abortEnable = vi.fn(async () => {}),
			cancel = vi.fn(async () => {
				listed = false;
				return { status: "canceled" };
			});
		let listed = true;
		const rt = startMakerControlRuntime({
			current: () => true,
			environment,
			leaderEpoch: 1,
			buildSha: "new",
			emit: vi.fn(),
			store: {
				listMakerControls: async () => [{ ...control }],
				setObservation: vi.fn(),
			},
			ledger: {
				listMakerRecoveryPage: async ({ mode }: { mode: string }) =>
					mode === "live"
						? [
								{
									target_id: marketMakerTargetId(id),
									billing_account_id: billingAccountId,
									mode,
									status: "open",
									order_id: orderId,
									created_at: new Date(),
									client_order_id: "coid",
									attributes: {
										market_id: `prediction-market:polymarket:${id}`,
										condition_id: id,
										token_id: "1001",
										side: "BUY",
										size_usdc: 2.35,
										limit_price: 0.47,
									},
								},
							]
						: [],
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			resolveVenue: async () => "live",
			readVenue: async () => ({
				orders: listed
					? [
							{
								orderId,
								conditionId: id,
								tokenId: "1001",
								price: "0.47",
								side: "BUY",
								originalSize: "5",
								matchedSize: "0",
							},
						]
					: [],
			}),
			executor: async () =>
				({
					cancelOrderWithOutcome: cancel,
					getOrder: async () => ({
						found: {
							order_id: orderId,
							status: "canceled",
							filled_size_usdc: 0,
						},
					}),
				}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(500);
			expect(cancel).not.toHaveBeenCalled();
			rt.setObserver(async () => ({
				enable,
				disable,
				abortEnable,
				stop: vi.fn(async () => {}),
				recovery: { revision: 1, venue: "live", markets: () => retained },
			}));
			await vi.advanceTimersByTimeAsync(3000);
			expect(enable).toHaveBeenCalledOnce();
			expect(abortEnable).toHaveBeenCalledOnce();
			expect(disable).not.toHaveBeenCalled();
			// Nothing is retained: the sweep cancelled the identified order.
			expect(cancel).toHaveBeenCalledWith(orderId);
			await vi.advanceTimersByTimeAsync(4000);
			expect(enable).toHaveBeenCalledTimes(2);
			expect(abortEnable).toHaveBeenCalledOnce();
			expect(disable).not.toHaveBeenCalled();
		} finally {
			await rt.stop();
			vi.useRealTimers();
		}
	});
	it.each([
		["empty", false],
		["restored", true],
	])(
		"a lane torn down for a stale control read starts again once reads recover, %s recovery map (bug.5268)",
		async (_name, restored) => {
			vi.useFakeTimers();
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const id = `0x${"1".repeat(64)}`;
			let mode: "ok" | "fail" = "ok";
			const control = {
				billingAccountId: "acct",
				environment: "preview",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				revision: 1,
				config: VALID_POLICY,
				riskStart: new Date(0),
				updatedAt: new Date(),
			};
			const markets = new Map(restored ? [[id, new Map()]] : []);
			const enable = vi.fn(async () => {}),
				disable = vi.fn(async () => {}),
				emit = vi.fn();
			const rt = startMakerControlRuntime({
				current: () => true,
				environment: "preview",
				leaderEpoch: 1,
				buildSha: "sha",
				emit,
				store: {
					listMakerControls: async () => {
						if (mode === "fail") throw new Error("timeout");
						return [{ ...control }];
					},
					setObservation: vi.fn(),
				},
				ledger: {
					listMakerRecoveryPage: async () => [],
					recordMakerCancelAck: vi.fn(),
					updateStatus: vi.fn(),
				} as never,
				resolveVenue: async () => "paper",
				readVenue: async () => ({ orders: [] }),
				executor: async () =>
					({
						cancelOrderWithOutcome: vi.fn(),
						getOrder: vi.fn(),
					}) as never,
			});
			try {
				rt.setObserver(async () => ({
					enable,
					disable,
					stop: vi.fn(async () => {}),
					recovery: { revision: 1, venue: "paper", markets: () => markets },
				}));
				await vi.advanceTimersByTimeAsync(20_000);
				expect(enable).toHaveBeenCalledTimes(1);
				mode = "fail";
				await vi.advanceTimersByTimeAsync(40_000);
				expect(disable).toHaveBeenCalledTimes(1);
				mode = "ok";
				await vi.advanceTimersByTimeAsync(60_000);
				expect(enable).toHaveBeenCalledTimes(2);
				expect(
					emit.mock.calls.filter(([f]) => f.phase === "lane_reenable_ok"),
				).toHaveLength(1);
			} finally {
				await rt.stop();
				vi.useRealTimers();
			}
		},
	);
	it("a stale-read teardown suspends the lane and keeps its games; an Off still disables it (bug.5268)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		let mode: "ok" | "fail" | "off" = "ok";
		const control = {
			billingAccountId: "acct",
			environment: "preview",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const enable = vi.fn(async () => {}),
			disable = vi.fn(async () => {}),
			suspend = vi.fn(async () => {});
		const rt = startMakerControlRuntime({
			current: () => true,
			environment: "preview",
			leaderEpoch: 1,
			buildSha: "sha",
			emit: vi.fn(),
			store: {
				listMakerControls: async () => {
					if (mode === "fail") throw new Error("timeout");
					return [
						mode === "off"
							? { ...control, desiredEnabled: false, revision: 2 }
							: { ...control },
					];
				},
				setObservation: vi.fn(),
			},
			ledger: {
				listMakerRecoveryPage: async () => [],
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			resolveVenue: async () => "paper",
			readVenue: async () => ({ orders: [] }),
			executor: async () =>
				({
					cancelOrderWithOutcome: vi.fn(),
					getOrder: vi.fn(),
				}) as never,
		});
		try {
			rt.setObserver(async () => ({
				enable,
				disable,
				suspend,
				stop: vi.fn(async () => {}),
				recovery: { revision: 1, venue: "paper", markets: () => new Map() },
			}));
			await vi.advanceTimersByTimeAsync(20_000);
			expect(enable).toHaveBeenCalledTimes(1);
			mode = "fail";
			await vi.advanceTimersByTimeAsync(40_000);
			// The stale read is lost knowledge: no game is ended.
			expect(suspend).toHaveBeenCalledTimes(1);
			expect(disable).not.toHaveBeenCalled();
			mode = "ok";
			await vi.advanceTimersByTimeAsync(60_000);
			expect(enable).toHaveBeenCalledTimes(2);
			// A human Off is intent: it still ends the games in progress.
			mode = "off";
			await vi.advanceTimersByTimeAsync(5_000);
			expect(disable).toHaveBeenCalledTimes(1);
			expect(suspend).toHaveBeenCalledTimes(1);
		} finally {
			await rt.stop();
			vi.useRealTimers();
		}
	});
	it("sweeps without retention and never admits when the venue listing fails", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const id = `0x${"1".repeat(64)}`,
			billingAccountId = "acct",
			environment = "candidate-a",
			orderId = "old";
		const control = {
			billingAccountId,
			environment,
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
			config: VALID_POLICY,
			riskStart: new Date(0),
			updatedAt: new Date(),
		};
		const retained = new Map([[id, new Map()]]);
		const emit = vi.fn();
		const enable = vi.fn(async () => {}),
			disable = vi.fn(async () => {}),
			cancel = vi.fn(async () => ({ status: "canceled" }));
		const rt = startMakerControlRuntime({
			current: () => true,
			environment,
			leaderEpoch: 1,
			buildSha: "new",
			emit,
			store: {
				listMakerControls: async () => [{ ...control }],
				setObservation: vi.fn(),
			},
			ledger: {
				listMakerRecoveryPage: async ({ mode }: { mode: string }) =>
					mode === "live"
						? [
								{
									target_id: marketMakerTargetId(id),
									billing_account_id: billingAccountId,
									mode,
									status: "open",
									order_id: orderId,
									created_at: new Date(),
									client_order_id: "coid",
									attributes: {
										market_id: `prediction-market:polymarket:${id}`,
										condition_id: id,
										token_id: "1001",
										side: "BUY",
										size_usdc: 2.35,
										limit_price: 0.47,
									},
								},
							]
						: [],
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			resolveVenue: async () => "live",
			readVenue: async () => {
				throw new Error("venue_unavailable");
			},
			executor: async () =>
				({
					cancelOrderWithOutcome: cancel,
					getOrder: async () => ({
						found: {
							order_id: orderId,
							status: "canceled",
							filled_size_usdc: 0,
						},
					}),
				}) as never,
		});
		try {
			await vi.advanceTimersByTimeAsync(500);
			expect(cancel).not.toHaveBeenCalled();
			rt.setObserver(async () => ({
				enable,
				disable,
				stop: vi.fn(async () => {}),
				recovery: { revision: 1, venue: "live", markets: () => retained },
			}));
			await vi.advanceTimersByTimeAsync(1100);
			expect(enable).not.toHaveBeenCalled();
			expect(retained.get(id)?.has(orderId)).toBe(false);
			expect(cancel).toHaveBeenCalledWith(orderId);
			expect(emit).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "venue_read_failed",
					error_code: expect.any(String),
				}),
				"maker venue read failed",
			);
		} finally {
			await rt.stop();
			vi.useRealTimers();
		}
	});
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
				.mockResolvedValueOnce([{ updated: 1 }])
				.mockResolvedValueOnce([]);
			const store = createMakerControlStore({ execute } as never);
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

	it("writes the restore outcome into the slate row, and the account read schema keeps it (bug.5288)", async () => {
		vi.useFakeTimers();
		try {
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			const { PolyAlgorithmSlateSchema } = await import(
				"@cogni/poly-node-contracts"
			);
			const written: unknown[] = [];
			const runtime = startMakerControlRuntime({
				environment: "local",
				leaderEpoch: 1,
				buildSha: "sha-restore-outcome",
				current: () => true,
				emit: vi.fn(),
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
					setObservationSlate: vi.fn(async (_key, val) => {
						written.push(val.slate);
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
			const restore = [
				{
					conditionId: "0xabc",
					outcome: "deferred" as const,
					reason: "market_unverified",
					at: "2026-12-22T11:23:36.700Z",
				},
			];
			runtime.reportSlate("acct", "poly.market-maker.two-sided", {
				changedAt: "2026-12-22T11:23:37.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 0, active: 0 },
				items: [],
				restore,
				digest: "digest-restore",
			});
			await vi.advanceTimersByTimeAsync(1_200);
			expect(written).toHaveLength(1);
			expect(written[0]).toMatchObject({ restore });
			expect(PolyAlgorithmSlateSchema.parse(written[0]).restore).toEqual(
				restore,
			);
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

	it("names a stale-read teardown and the re-enable after it, and stays silent on Off (bug.5268)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		let mode: "ok" | "fail" | "off" = "ok";
		const listMakerControls = vi.fn(async () => {
			if (mode === "fail")
				throw Object.assign(new Error("timeout"), { code: "57014" });
			if (mode === "off")
				return [baseRow({ desiredEnabled: false, revision: 2 })];
			return [baseRow()];
		});
		const emit = vi.fn();
		const sessionStop = vi.fn(async () => {});
		const boot = vi.fn(async () => sessionStop);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha-5268",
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
		runtime.setBoot(boot);
		const phases = (phase: string) =>
			emit.mock.calls.filter(([f]) => f.phase === phase);
		try {
			await vi.advanceTimersByTimeAsync(1_100);
			expect(boot).toHaveBeenCalledTimes(1);
			expect(phases("control_stale_teardown")).toHaveLength(0);

			// A control-read outage longer than the grace stops the lane, once, with its age.
			mode = "fail";
			await vi.advanceTimersByTimeAsync(40_000);
			expect(sessionStop).toHaveBeenCalledTimes(1);
			const teardown = phases("control_stale_teardown");
			expect(teardown).toHaveLength(1);
			expect(teardown[0]?.[0].stale_ms).toBeGreaterThan(30_000);

			// Reads resume: the lane starts again and the line says how long it took.
			mode = "ok";
			await vi.advanceTimersByTimeAsync(10_000);
			expect(boot).toHaveBeenCalledTimes(2);
			const reenabled = phases("lane_reenable_ok");
			expect(reenabled).toHaveLength(1);
			expect(reenabled[0]?.[0].elapsed_ms).toBeGreaterThan(0);

			// An operator Off is not a stale-read teardown.
			mode = "off";
			await vi.advanceTimersByTimeAsync(2_000);
			expect(phases("control_stale_teardown")).toHaveLength(1);

			// Teardown, then Off, then On: the re-enable line never spans the Off period.
			mode = "ok";
			await vi.advanceTimersByTimeAsync(2_000);
			mode = "fail";
			await vi.advanceTimersByTimeAsync(40_000);
			expect(phases("control_stale_teardown")).toHaveLength(2);
			mode = "off";
			await vi.advanceTimersByTimeAsync(5_000);
			mode = "ok";
			await vi.advanceTimersByTimeAsync(10_000);
			expect(boot).toHaveBeenCalledTimes(4);
			expect(phases("lane_reenable_ok")).toHaveLength(1);
		} finally {
			await runtime.stop();
			vi.useRealTimers();
		}
	});

	it("names what holds a torn-down lane back while its stop has not settled, then re-enables (bug.5268)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const slateWrites: Array<Record<string, unknown>> = [];
		let mode: "ok" | "fail" | "off" = "ok";
		const listMakerControls = vi.fn(async () => {
			if (mode === "fail") throw new Error("timeout");
			if (mode === "off")
				return [baseRow({ desiredEnabled: false, revision: 2 })];
			return [baseRow()];
		});
		const emit = vi.fn();
		let release: () => void = () => {};
		let hang = true;
		const sessionStop = vi.fn(async () => {
			if (!hang) return;
			hang = false;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		const boot = vi.fn(async () => sessionStop);
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha-5268",
			current: () => true,
			emit,
			store: {
				listMakerControls,
				setObservation: vi.fn(async () => {}),
				setObservationSlate: vi.fn(async (_key, val) => {
					slateWrites.push(val.slate);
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
		runtime.setBoot(boot);
		const phases = (phase: string) =>
			emit.mock.calls.filter(([f]) => f.phase === phase);
		try {
			await vi.advanceTimersByTimeAsync(1_100);
			runtime.reportSlate("acct", "poly.market-maker.two-sided", {
				changedAt: "2026-12-15T00:00:00.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 1, active: 0 },
				items: [],
				digest: "digest-a",
			});
			await vi.advanceTimersByTimeAsync(100);
			expect(slateWrites).toHaveLength(1);
			expect(slateWrites[0]).not.toHaveProperty("reenableBlocked");
			mode = "fail";
			await vi.advanceTimersByTimeAsync(40_000);
			expect(phases("control_stale_teardown")).toHaveLength(1);
			mode = "ok";
			// Reads are back but the stop never settled: the lane cannot start, and the line says why.
			await vi.advanceTimersByTimeAsync(20_000);
			expect(boot).toHaveBeenCalledTimes(1);
			const blocked = phases("lane_reenable_blocked");
			expect(blocked.length).toBeGreaterThanOrEqual(1);
			expect(blocked[0]?.[0]).toMatchObject({
				busy: true,
				busyPhase: "stopping",
				billing_account_id: "acct",
			});
			expect(typeof blocked[0]?.[0]?.busyMs).toBe("number");
			expect(blocked[0]?.[0]?.busyMs as number).toBeGreaterThanOrEqual(0);
			// The stop settles: the lane starts, the re-enable line is written, no more blocked lines.
			// The account read carries the same facts, from the database, not from logs.
			const shown = slateWrites.at(-1)?.reenableBlocked as
				| Record<string, unknown>
				| undefined;
			expect(shown).toMatchObject({
				admitted: false,
				observerReady: false,
				busy: true,
				busyPhase: "stopping",
				inflight: 0,
				bootFailures: 0,
				sweep: { notQuiet: true },
				tornDownAt: expect.any(String),
				checkedAt: expect.any(String),
			});
			expect(typeof shown?.busyMs).toBe("number");
			expect(shown?.busyMs as number).toBeGreaterThanOrEqual(0);
			// The account read parses the whole slate; a drifting blocker would null it.
			expect(
				PolyAlgorithmSlateSchema.safeParse(slateWrites.at(-1)).success,
			).toBe(true);
			// A blocker that stays is written again every minute.
			const blockedLines = phases("lane_reenable_blocked").length;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(phases("lane_reenable_blocked").length).toBeGreaterThan(
				blockedLines,
			);
			release();
			await vi.advanceTimersByTimeAsync(40_000);
			expect(slateWrites.at(-1)).not.toHaveProperty("reenableBlocked");
			expect(boot).toHaveBeenCalledTimes(2);
			expect(phases("lane_reenable_ok")).toHaveLength(1);
			const count = phases("lane_reenable_blocked").length;
			await vi.advanceTimersByTimeAsync(40_000);
			expect(phases("lane_reenable_blocked")).toHaveLength(count);

			// Teardown held by an unsettled stop, then the operator turns the lane Off:
			// the blocker leaves the slate and does not come back with the next On.
			hang = true;
			mode = "fail";
			await vi.advanceTimersByTimeAsync(40_000);
			expect(phases("control_stale_teardown")).toHaveLength(2);
			mode = "ok";
			await vi.advanceTimersByTimeAsync(5_000);
			expect(slateWrites.at(-1)).toHaveProperty("reenableBlocked");
			mode = "off";
			await vi.advanceTimersByTimeAsync(5_000);
			expect(slateWrites.at(-1)).not.toHaveProperty("reenableBlocked");
			const afterOff = phases("lane_reenable_blocked").length;
			mode = "ok";
			await vi.advanceTimersByTimeAsync(40_000);
			expect(slateWrites.at(-1)).not.toHaveProperty("reenableBlocked");
			// bug.5307: the next On is an enable that the unsettled stop still holds,
			// so its line is written (Loki only; the slate does not carry it).
			expect(phases("lane_reenable_blocked").length).toBeGreaterThan(afterOff);
		} finally {
			release();
			await runtime.stop();
			vi.useRealTimers();
		}
	});

	it("names a failed enable that no stale teardown preceded, and clears it at the re-enable (bug.5268)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const slateWrites: Array<Record<string, unknown>> = [];
		const emit = vi.fn();
		const enable = vi
			.fn(async () => {})
			.mockRejectedValueOnce(new Error("maker_recovery_stale"))
			.mockRejectedValueOnce(new Error("maker_recovery_stale"));
		const rt = startMakerControlRuntime({
			current: () => true,
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			emit,
			store: {
				listMakerControls: async () => [baseRow()],
				setObservation: vi.fn(),
				// The heartbeat statement never settles: no deadline guards it.
				setObservations: vi.fn(() => new Promise<void>(() => {})),
				setObservationSlate: vi.fn(async (_key, val) => {
					slateWrites.push(val.slate);
					return true;
				}),
			},
			ledger: {
				listMakerRecoveryPage: async () => [],
				recordMakerCancelAck: vi.fn(),
				updateStatus: vi.fn(),
			} as never,
			resolveVenue: async () => "paper",
			readVenue: async () => ({ orders: [] }),
			executor: async () =>
				({ cancelOrderWithOutcome: vi.fn(), getOrder: vi.fn() }) as never,
		});
		const phases = (phase: string) =>
			emit.mock.calls.filter(([f]) => f.phase === phase);
		try {
			rt.reportSlate("acct", "poly.market-maker.two-sided", {
				changedAt: "2026-12-15T00:00:00.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 1, active: 0 },
				items: [],
				digest: "digest-a",
			});
			rt.setObserver(async () => ({
				enable,
				disable: vi.fn(async () => {}),
				stop: vi.fn(async () => {}),
				recovery: { revision: 1, venue: "paper", markets: () => new Map() },
			}));
			await vi.advanceTimersByTimeAsync(3_500);
			// No stale teardown happened: the enable failed, and the read says so.
			expect(phases("control_stale_teardown")).toHaveLength(0);
			const failed = phases("lane_reenable_blocked");
			expect(failed.length).toBeGreaterThanOrEqual(1);
			expect(failed[0]?.[0]).toMatchObject({
				since_teardown_ms: null,
				bootFailures: expect.any(Number),
			});
			// The line names the failed enable. The account read carries it only once an
			// observation exists for the revision, as for every slate write.
			// The enable lands on its third try; the blocker leaves the read.
			await vi.advanceTimersByTimeAsync(20_000);
			expect(enable).toHaveBeenCalledTimes(3);
			const blockedBefore = phases("lane_reenable_blocked").length;
			await vi.advanceTimersByTimeAsync(40_000);
			expect(phases("lane_reenable_blocked")).toHaveLength(blockedBefore);
		} finally {
			await rt.stop();
			vi.useRealTimers();
		}
	});

	it("the blocker names how long a heartbeat write has been unsettled (bug.5268)", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/algorithms/market-maker/runtime"
		);
		const slateWrites: Array<Record<string, unknown>> = [];
		let mode: "ok" | "fail" = "ok";
		const emit = vi.fn();
		let release: () => void = () => {};
		let hang = true;
		const sessionStop = vi.fn(async () => {
			if (!hang) return;
			hang = false;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		const rt = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha-5268",
			current: () => true,
			emit,
			store: {
				listMakerControls: async () => {
					if (mode === "fail") throw new Error("timeout");
					return [baseRow()];
				},
				setObservation: vi.fn(async () => {}),
				// The first heartbeat lands; the next one never settles.
				setObservations: vi
					.fn(() => new Promise<void>(() => {}))
					.mockResolvedValueOnce(undefined),
				setObservationSlate: vi.fn(async (_key, val) => {
					slateWrites.push(val.slate);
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
		rt.setBoot(vi.fn(async () => sessionStop));
		try {
			rt.reportSlate("acct", "poly.market-maker.two-sided", {
				changedAt: "2026-12-15T00:00:00.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 1, active: 0 },
				items: [],
				digest: "digest-a",
			});
			await vi.advanceTimersByTimeAsync(15_000);
			mode = "fail";
			await vi.advanceTimersByTimeAsync(40_000);
			mode = "ok";
			await vi.advanceTimersByTimeAsync(5_000);
			const shown = slateWrites.at(-1)?.reenableBlocked as
				| Record<string, unknown>
				| undefined;
			expect(shown?.writePendingMs).toBeGreaterThan(30_000);
			expect(shown?.writePendingMs).toBeGreaterThan(30_000);
			expect(
				PolyAlgorithmSlateSchema.safeParse(slateWrites.at(-1)).success,
			).toBe(true);
		} finally {
			release();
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
