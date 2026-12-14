import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/wallet-analysis/server/copy-setup-read", () => ({
	getCopySetupForAccount: vi.fn(async () => ({ targets: [] })),
}));

import { createMakerControlFence } from "@/features/trading/maker-control";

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

describe("algorithm control command", () => {
	it("refuses stale revisions before writing", async () => {
		const { algorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([
				{ environment: "candidate-a", revision: 3, desired_enabled: 1 },
			])
			.mockResolvedValueOnce([]);
		const result = await algorithmApplyHandler(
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
		expect(result.status).toBe("conflict");
		expect(execute).toHaveBeenCalledTimes(2);
	});
	it("replays the original command regardless of jsonb key ordering", async () => {
		const { algorithmApplyHandler } = await import(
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
			.mockResolvedValueOnce([
				{ environment: "candidate-a", revision: 3, desired_enabled: 0 },
			])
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
		const result = await algorithmApplyHandler({ execute } as never, input, {
			accountId: "account",
			principalId: "actor",
			access: { accessKind: "owner", grantId: null },
		});
		expect(result).toEqual({
			status: "ok",
			data: { revision: 3, status: "accepted" },
		});
		expect(execute).toHaveBeenCalledTimes(2);
	});
});

describe("maker enable policy and idempotency", () => {
	const context = {
		accountId: "account",
		principalId: "actor",
		access: { accessKind: "owner" as const, grantId: null },
	};
	const input = {
		billing_account_id: "account",
		algorithm_id: "poly.market-maker.two-sided" as const,
		action: "enable" as const,
		expected_revision: 2,
		idempotency_key: "k",
	};
	it("uses a distinct local policy marker in seed, inventory and enable checks", async () => {
		const { PgDialect } = await import("drizzle-orm/pg-core");
		const { createMakerControlStore } = await import(
			"@/features/capability-plane/maker-control-store"
		);
		const { createAlgorithmApplyHandler, algorithmInventoryHandler } =
			await import("@/features/capability-plane/algorithm-control-handler");
		const dialect = new PgDialect();
		const statements: unknown[] = [];
		const execute = vi.fn(
			async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
				statements.push(...dialect.sqlToQuery(query).params);
				return [{ matches: true, approved: true }];
			},
		);
		await createMakerControlStore({
			transaction: async (fn: (tx: unknown) => unknown) => fn({ execute }),
		} as never).seedControl({
			billingAccountId: "account",
			environment: "local",
			algorithmId: input.algorithm_id,
			desiredEnabled: false,
			config: {},
			riskStart: new Date(0),
		});
		expect(
			statements.some(
				(value) =>
					typeof value === "string" &&
					value.includes('"approval":"local-policy-v1"'),
			),
		).toBe(true);
		statements.length = 0;
		const handlerExecute = vi
			.fn()
			.mockResolvedValueOnce([
				{ environment: "local", revision: 2, desired_enabled: 0 },
			])
			.mockResolvedValueOnce([])
			.mockImplementation(execute);
		await createAlgorithmApplyHandler(
			{ accountId: "account", config: {}, riskStart: new Date(0) },
			"local",
		)({ execute: handlerExecute } as never, input, context);
		expect(
			statements.some(
				(value) =>
					typeof value === "string" &&
					value.includes('"approval":"local-policy-v1"'),
			),
		).toBe(true);
		statements.length = 0;
		await algorithmInventoryHandler(
			{ resolveEffectiveKind: vi.fn() } as never,
			"local",
			{
				known: true,
				makerPolicies: [
					{ accountId: "account", config: {}, riskStart: new Date(0) },
				],
				lateSettleAccount: null,
			},
		)(
			{
				execute: vi.fn(async (query) => {
					statements.push(...dialect.sqlToQuery(query).params);
					return [];
				}),
			} as never,
			{},
			"account",
		);
		expect(
			statements.some(
				(value) =>
					typeof value === "string" &&
					value.includes('"approval":"local-policy-v1"'),
			),
		).toBe(true);
	});
	it("permits local enable only with matching policy and stop proof, never production", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const policy = { accountId: "account", config: {}, riskStart: new Date(0) };
		for (const [environment, approved, expected] of [
			["local", true, "ok"],
			["local", false, "conflict"],
			["production", true, "conflict"],
		] as const) {
			const execute = vi
				.fn()
				.mockResolvedValueOnce([
					{ environment, revision: 2, desired_enabled: 0 },
				])
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([{ approved }])
				.mockResolvedValue([]);
			expect(
				(
					await createAlgorithmApplyHandler(policy, environment)(
						{ execute } as never,
						input,
						context,
					)
				).status,
			).toBe(expected);
		}
	});
	it("refuses a reused key with a different payload", async () => {
		const { algorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const execute = vi
			.fn()
			.mockResolvedValueOnce([
				{ environment: "candidate-a", revision: 2, desired_enabled: 0 },
			])
			.mockResolvedValueOnce([
				{
					request: { ...input, action: "disable" },
					result: { revision: 2, status: "accepted" },
				},
			]);
		expect(
			(await algorithmApplyHandler({ execute } as never, input, context))
				.status,
		).toBe("conflict");
		expect(execute).toHaveBeenCalledTimes(2);
	});
	it("allows an approved candidate only after the saved-policy and stop proof check", async () => {
		const { createAlgorithmApplyHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const handler = createAlgorithmApplyHandler({
			accountId: "account",
			config: {},
			riskStart: new Date(0),
		});
		const execute = vi
			.fn()
			.mockResolvedValueOnce([
				{ environment: "candidate-a", revision: 2, desired_enabled: 0 },
			])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ approved: true }])
			.mockResolvedValue([]);
		expect(await handler({ execute } as never, input, context)).toEqual({
			status: "ok",
			data: { revision: 3, status: "accepted" },
		});
		expect(execute).toHaveBeenCalledTimes(5);
		const denied = vi
			.fn()
			.mockResolvedValueOnce([
				{ environment: "candidate-a", revision: 2, desired_enabled: 0 },
			])
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([{ approved: false }]);
		expect(
			(await handler({ execute: denied } as never, input, context)).status,
		).toBe("conflict");
		expect(denied).toHaveBeenCalledTimes(3);
	});
});

describe("maker recovery", () => {
	it("requires an exact terminal venue read and leaves unknown identities unconfirmed", async () => {
		const { recoverMakerOrders } = await import(
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
			"@/features/trading/maker-stop-recovery"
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
});

describe("leader maker control runtime", () => {
	it("acknowledges and refreshes an admitted On revision, then observes Off", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 2,
			updatedAt: new Date(),
		};
		const observations: { observedRevision: number; stopStatus: string }[] = [];
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
			"@/features/trading/maker-control-runtime"
		);
		let leader = true;
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 2,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
			"@/features/trading/maker-control-runtime"
		);
		const emit = vi.fn();
		const runtime = startMakerControlRuntime({
			environment: "production",
			leaderEpoch: 1,
			buildSha: "sha",
			lanes: [],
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
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 2,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
				"@/features/trading/maker-control-runtime"
			);
			const row = {
				billingAccountId: "acct",
				environment: "candidate-a",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				revision: 1,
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
				lanes: [{ billingAccountId: "acct", venue: "live" }],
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
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 2,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
			current: () => true,
			emit: vi.fn(),
			store: {
				listMakerControls: vi.fn(async () => [row]),
				setObservation: vi.fn(async (_key, value) => {
					observations.push(value.stopStatus);
				}),
			},
			ledger: {
				listMakerRecoveryPage: vi.fn(async () => [
					{ client_order_id: "late", order_id: orderId },
				]),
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

	it("expires a hung control read and never overlaps it", async () => {
		vi.useFakeTimers();
		const { startMakerControlRuntime } = await import(
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 1,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
			"@/features/trading/maker-control-runtime"
		);
		const row = {
			billingAccountId: "acct",
			environment: "production",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: false,
			revision: 4,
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
			lanes: [{ billingAccountId: "acct", venue: "live" }],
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
					markError,
				} as never,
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
	it("keeps copy runtime observation unavailable while preserving configured enablement", async () => {
		const { getCopySetupForAccount } = await import(
			"@/features/wallet-analysis/server/copy-setup-read"
		);
		vi.mocked(getCopySetupForAccount).mockResolvedValueOnce({
			targets: [
				{
					target_id: "target",
					active: true,
					policy: { effective_kind: "min_bet" },
				},
			],
		} as never);
		const { algorithmInventoryHandler } = await import(
			"@/features/capability-plane/algorithm-control-handler"
		);
		const result = await algorithmInventoryHandler({} as never, "candidate-a", {
			known: true,
			makerPolicies: [],
			lateSettleAccount: null,
		})({ execute: vi.fn(async () => []) } as never, {}, "acct");
		expect(result.algorithms).toEqual([
			expect.objectContaining({
				assignmentId: "copy:target",
				desiredEnabled: true,
				observation: null,
				stopStatus: null,
			}),
		]);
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
				config: {},
				policy_valid: true,
				observed_revision: 4,
				leader_epoch: 7,
				build_sha: "sha",
				stop_status: status,
				observed_at: new Date(),
			};
			const result = await algorithmInventoryHandler(
				{} as never,
				"candidate-a",
				{
					known: true,
					makerPolicies: [
						{ accountId: "acct", config: {}, riskStart: new Date(0) },
					],
					lateSettleAccount: null,
				},
			)({ execute: vi.fn(async () => [row]) } as never, {}, "acct");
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
						? -11_000
						: reason === "future_timestamp"
							? 60_000
							: -1_000),
			);
			const row = {
				environment: "candidate-a",
				algorithm_id: "poly.market-maker.two-sided",
				desired_enabled: 0,
				revision: 4,
				config: {},
				policy_valid: true,
				observed_revision: reason === "revision_mismatch" ? 3 : 4,
				leader_epoch: reason === "missing" ? null : 7,
				build_sha: "sha",
				stop_status: reason === "unconfirmed" ? "UNCONFIRMED" : "STOPPED",
				observed_at: observedAt,
			};
			const result = await algorithmInventoryHandler(
				{} as never,
				"candidate-a",
				{
					known: true,
					makerPolicies: [
						{ accountId: "acct", config: {}, riskStart: new Date(0) },
					],
					lateSettleAccount: null,
				},
			)({ execute: vi.fn(async () => [row]) } as never, {}, "acct");
			const maker = result.algorithms[0];
			expect(maker?.stopStatus).toBe(
				reason === null ? "confirmed" : "unavailable",
			);
			expect(maker?.observation).toEqual({
				observedRevision: row.observed_revision,
				leaderEpoch: row.leader_epoch,
				buildSha: "sha",
				status: row.stop_status,
				observedAt: observedAt.toISOString(),
				freshUntil: new Date(observedAt.getTime() + 10_000).toISOString(),
				availabilityReason: reason,
			});
		},
	);
});

describe("maker control timestamp projection", () => {
	it.each(["2026-12-14T18:15:22.000Z", new Date("2026-12-14T18:15:22.000Z")])(
		"normalizes driver timestamp %s",
		async (updatedAt) => {
			const { createMakerControlStore } = await import(
				"@/features/capability-plane/maker-control-store"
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
								updated_at: updatedAt,
							},
						]),
						{ cancel: vi.fn() },
					),
				{ array: vi.fn() },
			);
			const rows = await createMakerControlStore({
				$client: client,
			} as never).listMakerControls("production", ["acct"]);
			expect(rows[0]?.updatedAt).toEqual(new Date("2026-12-14T18:15:22.000Z"));
		},
	);
	it("rejects an invalid timestamp", async () => {
		const { createMakerControlStore } = await import(
			"@/features/capability-plane/maker-control-store"
		);
		const client = Object.assign(
			() =>
				Object.assign(Promise.resolve([{ updated_at: "invalid" }]), {
					cancel: vi.fn(),
				}),
			{ array: vi.fn() },
		);
		await expect(
			createMakerControlStore({ $client: client } as never).listMakerControls(
				"production",
				["acct"],
			),
		).rejects.toThrow("Invalid maker control timestamp");
	});
});

describe("maker control query cancellation", () => {
	it("handles cancellation failure while still awaiting the original query", async () => {
		vi.useFakeTimers();
		try {
			const { createMakerControlStore } = await import(
				"@/features/capability-plane/maker-control-store"
			);
			let resolveQuery!: (rows: never[]) => void;
			const query = new Promise<never[]>((resolve) => {
				resolveQuery = resolve;
			});
			let rejectCancellation!: (error: Error) => void;
			const cancellation = new Promise<void>((_resolve, reject) => {
				rejectCancellation = reject;
			});
			const catchCancellation = vi.spyOn(cancellation, "catch");
			const cancel = vi.fn(() => {
				rejectCancellation(new Error("cancel connection failed"));
				return cancellation;
			});
			const client = () => Object.assign(query, { cancel });
			const result = createMakerControlStore({
				$client: client,
			} as never).listMakerControls("local", ["acct"]);
			await vi.advanceTimersByTimeAsync(499);
			expect(cancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(cancel).toHaveBeenCalledOnce();
			expect(catchCancellation).toHaveBeenCalledOnce();
			resolveQuery([]);
			await expect(result).resolves.toEqual([]);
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
				"@/features/capability-plane/maker-control-store"
			);
			const { startMakerControlRuntime } = await import(
				"@/features/trading/maker-control-runtime"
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
			const rows = await store.listMakerControls("local", [account]);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.updatedAt).toBeInstanceOf(Date);
			expect(rows[0]?.desiredEnabled).toBe(false);
			const emit = vi.fn();
			const runtime = startMakerControlRuntime({
				environment: "local",
				leaderEpoch: 1,
				buildSha: "local-timestamp-proof",
				lanes: [{ billingAccountId: account, venue: "paper" }],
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
							observed_revision: rows[0]?.revision,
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
