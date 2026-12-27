// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `GET/POST /api/v1/poly/backtest/calibrations` (task.1791071375).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockRequireBacktestAccess = vi.fn();
const mockIsLiveCalibrationWallet = vi.fn();
const mockCalibrationExists = vi.fn();
const mockInsertBacktestCalibration = vi.fn();
const mockListBacktestCalibrations = vi.fn();
const mockGetSharedSandboxBacktestCapability = vi.fn();
const mockComputeBacktestCalibration = vi.fn();
const mockLogInfo = vi.fn();
let mockEnv = "candidate-a";

vi.mock("@/app/api/v1/poly/backtest/_auth", () => ({
	requireBacktestAccess: (...args: unknown[]) =>
		mockRequireBacktestAccess(...args),
}));
vi.mock("@/adapters/server/db/backtest-calibrations", () => ({
	isLiveCalibrationWallet: (...args: unknown[]) =>
		mockIsLiveCalibrationWallet(...args),
	calibrationExists: (...args: unknown[]) => mockCalibrationExists(...args),
	insertBacktestCalibration: (...args: unknown[]) =>
		mockInsertBacktestCalibration(...args),
	listBacktestCalibrations: (...args: unknown[]) =>
		mockListBacktestCalibrations(...args),
}));
vi.mock("@/bootstrap/backtest-runtime", () => ({
	getSharedSandboxBacktestCapability: () =>
		mockGetSharedSandboxBacktestCapability(),
}));
vi.mock(
	"@/bootstrap/capabilities/backtest-calibration-service",
	async (orig) => {
		const actual =
			await orig<
				typeof import("@/bootstrap/capabilities/backtest-calibration-service")
			>();
		return {
			...actual,
			computeBacktestCalibration: (...args: unknown[]) =>
				mockComputeBacktestCalibration(...args),
		};
	},
);
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		config: { DEPLOY_ENVIRONMENT: mockEnv },
		serviceDb: { $client: {} },
		log: { info: mockLogInfo, warn: vi.fn(), error: vi.fn() },
	}),
}));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging: (
		_meta: unknown,
		handler: (...args: unknown[]) => Promise<Response>,
	) => handler,
}));

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const WALLET = "0x1111111111111111111111111111111111111111";
const VALID_BODY = {
	backtestRunId: RUN_ID,
	wallet: WALLET,
	algorithmId: "poly.market-maker.two-sided",
	windowStart: "2026-12-20T00:00:00Z",
	windowEnd: "2026-12-26T00:00:00Z",
};
const SAMPLE_RECORD = {
	environment: "candidate-a",
	calibrationId: `cal:${"a".repeat(64)}`,
	algorithmId: "poly.market-maker.two-sided",
	cohortId: "poly.market-maker.two-sided:2026-12-20_2026-12-26",
	cohortSha256: `sha256:${"b".repeat(64)}`,
	backtestRunId: RUN_ID,
	armSpec: "k=v",
	armHash: "h1",
	commitSha: "c".repeat(40),
	policyHash: `sha256:${"d".repeat(64)}`,
	plannerDigest: `sha256:${"e".repeat(64)}`,
	configHash: "h1",
	evaluatedAt: "2026-12-27T18:00:00.000Z",
	windowStart: "2026-12-20T00:00:00.000Z",
	windowEnd: "2026-12-26T00:00:00.000Z",
	overlapMarkets: 1,
	liveSettledMarkets: 1,
	liveFills: 2,
	backtestFills: 2,
	liveCostUsdc: 50,
	backtestCostUsdc: 50,
	liveEdgePct: 10,
	backtestEdgePct: 12,
	edgeBiasPct: 2,
	edgeWmaePct: 2,
	fillRatio: 1,
	liveRewardsUsdc: null,
	modeledRewardsUsdc: null,
	rewardsRatio: null,
	stalePolicy: true,
	createdAt: "2026-12-27T18:00:00.000Z",
};

function callPost(body: unknown) {
	return new Request(
		"https://poly.cognidao.org/api/v1/poly/backtest/calibrations",
		{
			method: "POST",
			headers: {
				authorization: "Bearer agent-tok",
				"content-type": "application/json",
			},
			body: typeof body === "string" ? body : JSON.stringify(body),
		},
	);
}

describe("calibrations route", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEnv = "candidate-a";
		mockRequireBacktestAccess.mockResolvedValue({
			ok: true,
			userId: "agent-1",
			via: "bearer",
		});
		mockIsLiveCalibrationWallet.mockResolvedValue(false);
		mockCalibrationExists.mockResolvedValue(false);
		mockGetSharedSandboxBacktestCapability.mockReturnValue({
			getRunStatus: vi.fn(),
		});
		mockComputeBacktestCalibration.mockResolvedValue({
			ok: true,
			patched: false,
			input: SAMPLE_RECORD,
		});
		mockInsertBacktestCalibration.mockResolvedValue({
			inserted: true,
			record: SAMPLE_RECORD,
		});
		mockListBacktestCalibrations.mockResolvedValue([SAMPLE_RECORD]);
	});

	it("computes and persists calibration for poly.backtest:run bearer in non-prod (stalePolicy=true)", async () => {
		const { POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		const res = await (
			POST as unknown as (ctx: unknown, req: Request) => Promise<Response>
		)({}, callPost(VALID_BODY));
		expect(res.status).toBe(201);
		expect(mockComputeBacktestCalibration).toHaveBeenCalledWith(
			expect.objectContaining({ stalePolicy: true }),
		);
		expect(mockLogInfo).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.backtest.calibration.computed",
				environment: "candidate-a",
				stalePolicy: true,
				verifiedLiveWallet: false,
			}),
			"poly.backtest.calibration.computed",
		);
	});

	it("rejects forged metric fields and caller-supplied stalePolicy with 400", async () => {
		const { POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		for (const bad of [
			{ ...VALID_BODY, edgeBiasPct: 0 },
			{ ...VALID_BODY, stalePolicy: true },
			{ ...VALID_BODY, environment: "production" },
			"{not-json",
		]) {
			const res = await (
				POST as unknown as (ctx: unknown, req: Request) => Promise<Response>
			)({}, callPost(bad));
			expect(res.status).toBe(400);
		}
		expect(mockComputeBacktestCalibration).not.toHaveBeenCalled();
	});

	it("fails closed with 422 wallet_not_registered in production when wallet is unverified", async () => {
		mockEnv = "production";
		mockIsLiveCalibrationWallet.mockResolvedValue(false);
		const { POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		const res = await (
			POST as unknown as (ctx: unknown, req: Request) => Promise<Response>
		)({}, callPost(VALID_BODY));
		expect(res.status).toBe(422);
		expect((await res.json()).error).toBe("wallet_not_registered");
		expect(mockCalibrationExists).not.toHaveBeenCalled();
	});

	it("returns 503 calibration_store_unavailable when wallet check throws", async () => {
		mockIsLiveCalibrationWallet.mockRejectedValue(new Error("db down"));
		const { POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		const res = await (
			POST as unknown as (ctx: unknown, req: Request) => Promise<Response>
		)({}, callPost(VALID_BODY));
		expect(res.status).toBe(503);
		expect((await res.json()).error).toBe("calibration_store_unavailable");
	});

	it("returns 409 calibration_exists from fast pre-check before touching sandbox", async () => {
		mockCalibrationExists.mockResolvedValue(true);
		const { POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		const res = await (
			POST as unknown as (ctx: unknown, req: Request) => Promise<Response>
		)({}, callPost(VALID_BODY));
		expect(res.status).toBe(409);
		expect(mockGetSharedSandboxBacktestCapability).not.toHaveBeenCalled();
		expect(mockComputeBacktestCalibration).not.toHaveBeenCalled();
	});

	it("returns 503 sandbox_unavailable when capability is null and 200 on GET", async () => {
		mockGetSharedSandboxBacktestCapability.mockReturnValue(null);
		const { GET, POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		const postRes = await (
			POST as unknown as (ctx: unknown, req: Request) => Promise<Response>
		)({}, callPost(VALID_BODY));
		expect(postRes.status).toBe(503);

		const getRes = await (
			GET as unknown as (ctx: unknown, req: Request) => Promise<Response>
		)(
			{},
			new Request(
				"https://poly.cognidao.org/api/v1/poly/backtest/calibrations?limit=5",
			),
		);
		expect(getRes.status).toBe(200);
		expect((await getRes.json()).calibrations).toHaveLength(1);
	});

	it("admits verified wallet in production with stalePolicy=false, rejects unknown/local/future window, and maps DB errors/races", async () => {
		const { POST } = await import(
			"@/app/api/v1/poly/backtest/calibrations/route"
		);
		const runPost = (body: unknown) =>
			(POST as unknown as (ctx: unknown, req: Request) => Promise<Response>)(
				{},
				callPost(body),
			);

		mockEnv = "production";
		mockIsLiveCalibrationWallet.mockResolvedValue(true);
		const okProd = await runPost(VALID_BODY);
		expect(okProd.status).toBe(201);
		expect(mockComputeBacktestCalibration).toHaveBeenCalledWith(
			expect.objectContaining({ stalePolicy: false }),
		);

		mockIsLiveCalibrationWallet.mockResolvedValue(false);
		for (const env of ["unknown", "local"]) {
			mockEnv = env;
			const denied = await runPost(VALID_BODY);
			expect(denied.status).toBe(422);
		}

		mockEnv = "candidate-a";
		const futureEnd = await runPost({
			...VALID_BODY,
			windowEnd: new Date(Date.now() + 86_400_000).toISOString(),
		});
		expect(futureEnd.status).toBe(400);

		mockCalibrationExists.mockRejectedValueOnce(new Error("boom"));
		expect((await runPost(VALID_BODY)).status).toBe(503);

		mockInsertBacktestCalibration.mockRejectedValueOnce(new Error("boom"));
		expect((await runPost(VALID_BODY)).status).toBe(503);

		mockInsertBacktestCalibration.mockResolvedValueOnce({ inserted: false });
		expect((await runPost(VALID_BODY)).status).toBe(409);
	});
});
