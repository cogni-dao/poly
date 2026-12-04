// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5080 — REDEEM_PROTOCOL_GATE.
 *
 * CTF redeem code never handles a Protocol V2 position id. Until
 * task.1791071016, the periodic redeem diff and the owner Redeem route skip V2
 * conditions with logged reason `protocol_v2_redeem_deferred`: no CTF multicall,
 * no `unknown` outcome row, no per-tick enqueue repeat.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { getContainer } = vi.hoisted(() => ({ getContainer: vi.fn() }));

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/bootstrap/container", () => ({ getContainer }));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(_config: unknown, handler: (...args: never[]) => Promise<Response>) =>
		(request: Request) =>
			handler(
				{ log: routeLog } as never,
				request as never,
				{ id: "user-1" } as never,
			),
}));
vi.mock("@/bootstrap/poly-trader-wallet", () => ({
	getPolyTraderWalletAdapter: vi.fn(),
	WalletAdapterUnconfiguredError: class extends Error {},
}));
vi.mock("@/features/redeem", () => ({
	resolveRedeemCandidatesForCondition: vi.fn(async () => {
		throw new Error("a CTF multicall path must not run for a V2 condition");
	}),
}));
vi.mock("@/features/redeem/mirror-ledger-lifecycle", () => ({
	mirrorRedeemLifecycleToLedger: vi.fn(),
}));
vi.mock(
	"@/features/wallet-analysis/server/wallet-analysis-service",
	() => ({ invalidateWalletAnalysisCaches: vi.fn() }),
);
vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => ({ POLYGON_RPC_URL: undefined }),
}));

const routeLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

import { POST } from "@/app/api/v1/poly/wallet/positions/redeem/route";
import { runRedeemDiffTick } from "@/features/redeem/redeem-diff";

const FUNDER = "0x1111111111111111111111111111111111111111" as const;
const V2_DEFERRED = "poly.redeem.protocol_v2_deferred";

/**
 * A Protocol V2 position id, high to low:
 * `moduleId(8) | baseHash(128) | arity(16) | reserved(64) | chain(16) | cond(16) | outcome(8)`.
 * Module 1 = Binary, reserved bits zero, outcome index 1.
 */
const V2_POSITION_ID =
	(1n << 248n) | (0xabcdef0123456789n << 120n) | (2n << 104n) | 1n;
/** The V2 ConditionId: the same 31 bytes right-padded with a zero byte. */
const V2_CONDITION =
	`0x${((V2_POSITION_ID >> 8n) << 8n).toString(16).padStart(64, "0")}` as `0x${string}`;
const CTF_CONDITION = `0x${"12".repeat(32)}` as `0x${string}`;
/** A Conditional Tokens id: keccak-shaped, module byte 0. */
const CTF_ASSET = "4242424242424242424242424242424242424242";

const position = (conditionId: string, asset: string) => ({
	conditionId,
	asset,
});

function tickDeps(positions: unknown[]) {
	const info = vi.fn();
	const enqueueForCondition = vi.fn(async () => undefined);
	return {
		info,
		enqueueForCondition,
		deps: {
			dataApiClient: { listAllUserPositions: vi.fn(async () => positions) },
			funderAddress: FUNDER,
			// The V2 condition is never a known row: that is the point of the gate.
			redeemJobs: { listKnownConditionsForFunder: vi.fn(async () => []) },
			subscriber: { enqueueForCondition },
			log: { info, warn: vi.fn() },
		} as never,
	};
}

describe("runRedeemDiffTick — REDEEM_PROTOCOL_GATE", () => {
	it("defers a V2 condition: no enqueue (so no CTF multicall or unknown row), logged and counted as known", async () => {
		const t = tickDeps([position(V2_CONDITION, V2_POSITION_ID.toString())]);

		await runRedeemDiffTick(t.deps);

		expect(t.enqueueForCondition).not.toHaveBeenCalled();
		expect(t.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: V2_DEFERRED,
				reason: "protocol_v2_redeem_deferred",
				funder: FUNDER,
				v2_deferred_condition_count: 1,
				v2_deferred_condition_ids: [V2_CONDITION],
			}),
			expect.any(String),
		);
		// Counted as known: the diff is empty, not "1 condition to classify".
		expect(t.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "feature.poly_redeem.diff_tick.complete",
				diff_size: 0,
				api_condition_count: 0,
				v2_deferred_condition_count: 1,
			}),
			expect.any(String),
		);
	});

	it("does not repeat on the next tick", async () => {
		const t = tickDeps([position(V2_CONDITION, V2_POSITION_ID.toString())]);
		await runRedeemDiffTick(t.deps);
		await runRedeemDiffTick(t.deps);
		expect(t.enqueueForCondition).not.toHaveBeenCalled();
	});

	it("still classifies a CTF condition held next to a V2 one", async () => {
		const t = tickDeps([
			position(V2_CONDITION, V2_POSITION_ID.toString()),
			position(CTF_CONDITION, CTF_ASSET),
		]);

		await runRedeemDiffTick(t.deps);

		expect(t.enqueueForCondition).toHaveBeenCalledTimes(1);
		expect(t.enqueueForCondition.mock.calls[0]?.[0]).toBe(CTF_CONDITION);
	});
});

describe("owner Redeem route — REDEEM_PROTOCOL_GATE", () => {
	beforeEach(() => {
		getContainer.mockReset();
		routeLog.info.mockReset();
	});

	const redeem = (conditionId: string) =>
		POST(
			new Request("http://localhost/api/v1/poly/wallet/positions/redeem", {
				method: "POST",
				body: JSON.stringify({ condition_id: conditionId }),
			}) as never,
		);

	it("answers a V2 condition 409 protocol_v2_redeem_deferred before any pipeline read", async () => {
		const response = await redeem(V2_CONDITION);

		expect(response.status).toBe(409);
		await expect(response.json()).resolves.toEqual({
			error: "not_redeemable",
			reason: "protocol_v2_redeem_deferred",
		});
		expect(getContainer).not.toHaveBeenCalled();
		expect(routeLog.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: V2_DEFERRED,
				reason: "protocol_v2_redeem_deferred",
				condition_id: V2_CONDITION,
				surface: "owner_redeem_route",
			}),
			expect.any(String),
		);
	});

	it("lets a CTF condition through to the pipeline lookup", async () => {
		getContainer.mockImplementation(() => {
			throw new Error("reached the container");
		});

		await expect(redeem(CTF_CONDITION)).rejects.toThrow("reached the container");
		expect(getContainer).toHaveBeenCalledOnce();
	});
});
