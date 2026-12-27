// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for calibration contracts, DB adapter helpers,
 * and `requireBacktestAccess` for `poly.backtest.calibrations.write`
 * (task.1791071327, updated in task.1791071375).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BACKTEST_CALIBRATION_RETENTION_BATCH_SIZE,
	calibrationExists,
	insertBacktestCalibration,
	isLiveCalibrationWallet,
	listBacktestCalibrations,
	pruneBacktestCalibrations,
} from "@/adapters/server/db/backtest-calibrations";
import {
	BacktestCalibrationComputeRequestSchema,
	BacktestCalibrationInputSchema,
	computeCalibrationPolicyHash,
	deriveDeterministicCalibrationId,
} from "@/features/backtest/calibration-contract";

const VALID_INPUT = {
	calibrationId: "cal-20261227-mm",
	algorithmId: "poly.market-maker.two-sided" as const,
	cohortId: "cohort-dec27",
	cohortSha256: `sha256:${"b".repeat(64)}`,
	policyHash: "sha256:policy-v1",
	plannerDigest: "sha256:planner-v1",
	configHash: "sha256:config-v1",
	evaluatedAt: "2026-12-27T06:00:00.000Z",
	windowStart: "2026-12-20T00:00:00.000Z",
	windowEnd: "2026-12-27T00:00:00.000Z",
	overlapMarkets: 22,
	liveSettledMarkets: 25,
	liveFills: 100,
	backtestFills: 95,
	liveCostUsdc: 500,
	backtestCostUsdc: 480,
	liveEdgePct: -1.5,
	backtestEdgePct: -0.5,
	edgeBiasPct: 1.0,
	edgeWmaePct: 2.0,
	fillRatio: 0.95,
	liveRewardsUsdc: null,
	modeledRewardsUsdc: null,
	rewardsRatio: null,
	stalePolicy: false,
};

function makeFakeSql(returnValue: unknown) {
	const calls: { text: string; params?: unknown[] }[] = [];
	const sql = {
		begin: async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({
				unsafe: async (text: string, params?: unknown[]) => {
					calls.push({ text, params });
					if (text.startsWith("SET LOCAL")) return [];
					return returnValue;
				},
			}),
	};
	return { sql: sql as never, calls };
}

describe("BacktestCalibrationInputSchema", () => {
	it("accepts valid input and rejects caller-supplied environment", () => {
		expect(BacktestCalibrationInputSchema.safeParse(VALID_INPUT).success).toBe(
			true,
		);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				environment: "production",
			}).success,
		).toBe(false);
	});

	it("enforces window order, overlap bound, finiteness, and edgeBiasPct consistency", () => {
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				windowEnd: "2026-12-19T00:00:00.000Z",
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				overlapMarkets: 30,
				liveSettledMarkets: 25,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				edgeBiasPct: 2.5,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				liveEdgePct: null,
				edgeBiasPct: 1.0,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				liveEdgePct: null,
				edgeBiasPct: null,
			}).success,
		).toBe(true);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				fillRatio: Number.POSITIVE_INFINITY,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				rewardsRatio: Number.NaN,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				liveFills: 2_147_483_648,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationInputSchema.safeParse({
				...VALID_INPUT,
				evaluatedAt: "2026-12-27 06:00:00",
			}).success,
		).toBe(false);
	});
});

describe("backtest-calibrations DB adapter", () => {
	it("uses SET LOCAL statement_timeout = '2s' and handles insert conflicts", async () => {
		const row = {
			environment: "production",
			calibration_id: VALID_INPUT.calibrationId,
			algorithm_id: VALID_INPUT.algorithmId,
			cohort_id: VALID_INPUT.cohortId,
			cohort_sha256: VALID_INPUT.cohortSha256,
			backtest_run_id: null,
			arm_spec: null,
			arm_hash: null,
			commit_sha: null,
			policy_hash: VALID_INPUT.policyHash,
			planner_digest: VALID_INPUT.plannerDigest,
			config_hash: VALID_INPUT.configHash,
			evaluated_at: VALID_INPUT.evaluatedAt,
			window_start: VALID_INPUT.windowStart,
			window_end: VALID_INPUT.windowEnd,
			overlap_markets: 22,
			live_settled_markets: 25,
			live_fills: 100,
			backtest_fills: 95,
			live_cost_usdc: 500,
			backtest_cost_usdc: 480,
			live_edge_pct: -1.5,
			backtest_edge_pct: -0.5,
			edge_bias_pct: 1.0,
			edge_wmae_pct: 2.0,
			fill_ratio: 0.95,
			live_rewards_usdc: null,
			modeled_rewards_usdc: null,
			rewards_ratio: null,
			stale_policy: false,
			created_at: VALID_INPUT.evaluatedAt,
		};

		const ok = makeFakeSql([row]);
		const inserted = await insertBacktestCalibration(ok.sql, {
			environment: "production",
			input: BacktestCalibrationInputSchema.parse(VALID_INPUT),
		});
		expect(inserted.inserted).toBe(true);
		expect(ok.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(ok.calls[1]?.text).toContain(
			"ON CONFLICT (environment, calibration_id) DO NOTHING",
		);
		expect(ok.calls[1]?.params?.[0]).toBe("production");

		const dup = makeFakeSql([]);
		const res = await insertBacktestCalibration(dup.sql, {
			environment: "production",
			input: BacktestCalibrationInputSchema.parse(VALID_INPUT),
		});
		expect(res).toEqual({ inserted: false });
	});

	it("lists bounded rows and prunes in ctid batches", async () => {
		const list = makeFakeSql([]);
		await listBacktestCalibrations(list.sql, {
			environment: "production",
			algorithmId: "poly.rewards-maker",
			limit: 500,
		});
		expect(list.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(list.calls[1]?.params).toEqual([
			"production",
			"poly.rewards-maker",
			50,
		]);

		const prune = makeFakeSql(Object.assign([], { count: 12 }));
		const deleted = await pruneBacktestCalibrations(
			prune.sql,
			"2026-06-01T00:00:00.000Z",
		);
		expect(deleted).toBe(12);
		expect(prune.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(prune.calls[1]?.text).toContain("WHERE ctid IN");
		expect(prune.calls[1]?.text).toContain("ORDER BY evaluated_at ASC");
		expect(prune.calls[1]?.params).toEqual([
			"2026-06-01T00:00:00.000Z",
			BACKTEST_CALIBRATION_RETENTION_BATCH_SIZE,
		]);
		const pruneRc = makeFakeSql(Object.assign([], { rowCount: 7 }));
		expect(
			await pruneBacktestCalibrations(pruneRc.sql, "2026-06-01T00:00:00.000Z"),
		).toBe(7);
	});
});

const mockGetSessionUser = vi.fn();
const mockAuthorizeRoute = vi.fn();
const mockAdminCheck = vi.fn();

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: () => mockGetSessionUser(),
}));

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		agentAuthority: {
			authorizeRoute: (...args: unknown[]) => mockAuthorizeRoute(...args),
			adminCheck: (...args: unknown[]) => mockAdminCheck(...args),
		},
		log: { info: vi.fn(), warn: vi.fn() },
	}),
}));

describe("requireBacktestAccess for calibrations.write", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("admits a poly.backtest:run bearer, denies non-grant non-admin bearer, and enforces cookie CSRF", async () => {
		const { requireBacktestAccess } = await import(
			"@/app/api/v1/poly/backtest/_auth"
		);
		mockGetSessionUser.mockResolvedValue({ id: "agent-1" });
		mockAuthorizeRoute.mockResolvedValue({
			decision: "allow",
			basis: "agent_role",
		});
		mockAdminCheck.mockResolvedValue("deny");

		const req = new Request(
			"https://poly.cognidao.org/api/v1/poly/backtest/calibrations",
			{
				method: "POST",
				headers: { authorization: "Bearer tok" },
			},
		);
		const writeRes = await requireBacktestAccess(
			req,
			"poly.backtest.calibrations.write",
			"poly.backtest.calibrations.write",
		);
		expect(writeRes.ok).toBe(true);
		expect(mockAuthorizeRoute).toHaveBeenCalledWith(
			expect.objectContaining({
				routeId: "poly.backtest.calibrations.write",
				via: "bearer",
			}),
		);

		mockAuthorizeRoute.mockResolvedValueOnce({
			decision: "deny",
			code: "authz_denied",
			reason: "missing_role",
		});
		const deniedRes = await requireBacktestAccess(
			req,
			"poly.backtest.calibrations.write",
			"poly.backtest.calibrations.write",
		);
		expect(deniedRes.ok).toBe(false);
		if (!deniedRes.ok) expect(deniedRes.response.status).toBe(403);

		const csrfDenied = await requireBacktestAccess(
			new Request(
				"https://poly.cognidao.org/api/v1/poly/backtest/calibrations",
				{
					method: "POST",
					headers: {
						origin: "https://evil.example",
						host: "poly.cognidao.org",
					},
				},
			),
			"poly.backtest.calibrations.write",
			"poly.backtest.calibrations.write",
		);
		expect(csrfDenied.ok).toBe(false);
		if (!csrfDenied.ok) expect(csrfDenied.response.status).toBe(403);
	});
});

describe("BacktestCalibrationComputeRequestSchema and helpers", () => {
	const BASE = {
		backtestRunId: "11111111-2222-4333-8444-555555555555",
		wallet: "0xAbCd000000000000000000000000000000001234",
		algorithmId: "poly.market-maker.two-sided" as const,
		windowStart: "2026-12-20T00:00:00Z",
		windowEnd: "2026-12-27T00:00:00Z",
	};

	it("accepts minimal untrusted refs and lowercases backtestRunId", () => {
		const res = BacktestCalibrationComputeRequestSchema.safeParse({
			...BASE,
			backtestRunId: "11111111-2222-4333-8444-555555555555".toUpperCase(),
		});
		expect(res.success).toBe(true);
		if (res.success) {
			expect(res.data.backtestRunId).toBe(BASE.backtestRunId);
			expect(res.data.armIndex).toBe(0);
			expect(res.data.includeRewardsWindow).toBe(false);
		}
	});

	it("rejects caller-supplied stalePolicy, calibrationId, environment, hashes, and metric numbers", () => {
		for (const extra of [
			{ stalePolicy: true },
			{ calibrationId: "cal-evil" },
			{ environment: "production" },
			{ evaluatedAt: "2026-12-27T00:00:00Z" },
			{ policyHash: "sha256:fake" },
			{ plannerDigest: "sha256:fake" },
			{ configHash: "sha256:fake" },
			{ cohortSha256: `sha256:${"a".repeat(64)}` },
			{ commitSha: "a".repeat(40) },
			{ armSpec: "fake" },
			{ armHash: "fake" },
			{ edgeBiasPct: 0 },
			{ liveEdgePct: 1.5 },
		]) {
			expect(
				BacktestCalibrationComputeRequestSchema.safeParse({
					...BASE,
					...extra,
				}).success,
			).toBe(false);
		}
	});

	it("enforces window order, 90d cap, and includeRewardsWindow algorithm restriction", () => {
		expect(
			BacktestCalibrationComputeRequestSchema.safeParse({
				...BASE,
				windowEnd: BASE.windowStart,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationComputeRequestSchema.safeParse({
				...BASE,
				windowStart: "2026-09-01T00:00:00Z",
				windowEnd: "2026-12-27T00:00:00Z",
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationComputeRequestSchema.safeParse({
				...BASE,
				includeRewardsWindow: true,
			}).success,
		).toBe(false);
		expect(
			BacktestCalibrationComputeRequestSchema.safeParse({
				...BASE,
				algorithmId: "poly.rewards-maker",
				includeRewardsWindow: true,
			}).success,
		).toBe(true);
	});

	it("derives canonical cal:<sha256> IDs safe against +HH:MM offsets and case", () => {
		const idA = deriveDeterministicCalibrationId({
			algorithmId: "poly.market-maker.two-sided",
			armIndex: 0,
			backtestRunId: BASE.backtestRunId.toUpperCase(),
			includeRewardsWindow: false,
			wallet: BASE.wallet,
			windowStart: "2026-12-20T02:00:00+02:00",
			windowEnd: "2026-12-27T00:00:00Z",
		});
		const idB = deriveDeterministicCalibrationId({
			algorithmId: "poly.market-maker.two-sided",
			armIndex: 0,
			backtestRunId: BASE.backtestRunId,
			includeRewardsWindow: false,
			wallet: BASE.wallet.toLowerCase(),
			windowStart: "2026-12-20T00:00:00.000Z",
			windowEnd: "2026-12-27T00:00:00.000Z",
		});
		expect(idA).toBe(idB);
		expect(idA).toMatch(/^cal:[a-f0-9]{64}$/);
	});

	it("produces stable sha256 policyHash independent of runId/manifest", () => {
		const h = computeCalibrationPolicyHash({
			algorithmId: "poly.market-maker.two-sided",
			armHash: "hash1",
			armSpec: "k=v",
			commitSha: "a".repeat(40),
		});
		expect(h).toMatch(/^sha256:[a-f0-9]{64}$/);
	});

	it("runs calibrationExists and isLiveCalibrationWallet with SET LOCAL statement_timeout", async () => {
		const existsSql = makeFakeSql([{ found: 1 }]);
		expect(
			await calibrationExists(existsSql.sql, {
				environment: "production",
				calibrationId: "cal:abc",
			}),
		).toBe(true);
		expect(existsSql.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");

		const walletSql = makeFakeSql([]);
		expect(
			await isLiveCalibrationWallet(walletSql.sql, {
				environment: "production",
				algorithmId: "poly.rewards-maker",
				wallet: BASE.wallet,
			}),
		).toBe(false);
		expect(walletSql.calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(walletSql.calls[1]?.text).toContain("JOIN poly_algorithm_controls");
		expect(walletSql.calls[1]?.params).toEqual([
			BASE.wallet.toLowerCase(),
			"poly.rewards-maker",
			"production",
		]);
	});
});

describe("startBacktestReconcilerJob calibration retention", () => {
	it("prunes poly_backtest_calibrations even when capability() returns null", async () => {
		const { startBacktestReconcilerJob } = await import(
			"@/bootstrap/jobs/backtest-reconciler.job"
		);
		const sqlObj = makeFakeSql(Object.assign([], { count: 2 }));
		const stop = startBacktestReconcilerJob({
			sql: sqlObj.sql,
			environment: "production",
			capability: () => null,
			logger: {
				child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
			} as never,
			firstDelayMs: 5,
			pollMs: 60_000,
		});
		try {
			await new Promise((r) => setTimeout(r, 40));
		} finally {
			stop();
		}
		expect(
			sqlObj.calls.some((c) =>
				c.text.includes("DELETE FROM poly_backtest_calibrations"),
			),
		).toBe(true);
		expect(
			sqlObj.calls.some((c) =>
				c.text.includes("DELETE FROM poly_backtest_runs"),
			),
		).toBe(false);
	});
});
