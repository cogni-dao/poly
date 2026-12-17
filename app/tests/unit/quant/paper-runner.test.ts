// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	command,
	reconcileEvidence,
	requireCapability,
	verifyActiveEnrollment,
} from "../../../../scripts/quant/paper-runner.mjs";

afterEach(() => vi.unstubAllGlobals());
describe("paper runner safety", () => {
	it("runs standalone runner refusal assertions", async () => {
		await import("../../../../scripts/quant/paper-runner.test.mjs");
	});
	it("runs standalone conservative reporting assertions", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--test",
				fileURLToPath(
					new URL(
						"../../../../scripts/quant/paper-experiments.test.mjs",
						import.meta.url,
					),
				),
			],
			{ encoding: "utf8" },
		);
		expect(
			result.status,
			`${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
		).toBe(0);
	});

	it("replays the identical disable key after an uncertain submission", async () => {
		const dir = await mkdtemp(join(tmpdir(), "paper-runner-"));
		const bodies: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init: { body: string }) => {
				bodies.push(init.body);
				if (bodies.length === 1) throw new Error("timeout");
				return { ok: true, json: async () => ({ revision: 3 }) };
			}),
		);
		const ctx = { owner: { account: "account" }, key: "secret" };
		try {
			await expect(command(dir, ctx, "disable", 2)).rejects.toThrow("timeout");
			await command(dir, ctx, "disable", 2);
			expect(bodies[1]).toBe(bodies[0]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
	it("refuses registration on a different build", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce({
				ok: true,
				json: async () => ({ buildSha: "other" }),
			}),
		);
		await expect(requireCapability("reviewed")).rejects.toThrow(
			"build mismatch",
		);
	});
	it.each(["first_order", "continuous"])(
		"requires active paper caps for %s",
		(stopPolicy) => {
			const spec = {
				experimentId: "experiment",
				arm: "arm",
				stopPolicy,
				stopAt: "2030-01-01T00:00:00.000Z",
			};
			const enrollment = {
				...spec,
				retiredAt: null,
				perOrderUsdcCap: 8,
				dailyUsdcCap: 10000,
			};
			expect(verifyActiveEnrollment(enrollment, spec)).toBe(true);
			expect(
				verifyActiveEnrollment({ ...enrollment, dailyUsdcCap: null }, spec),
			).toBe(false);
			expect(
				verifyActiveEnrollment({ ...enrollment, perOrderUsdcCap: 9 }, spec),
			).toBe(false);
			expect(
				verifyActiveEnrollment({ ...enrollment, retiredAt: spec.stopAt }, spec),
			).toBe(false);
		},
	);
	it.each(["first_order", "continuous"])(
		"requires matching ledger and venue receipts for %s",
		(stopPolicy) => {
			const ctx = {
				owner: { account: "account" },
				spec: {
					stopPolicy,
					tokenIds: ["token", "other"],
					buildSha: "build",
					version: "version",
					configDigest: "digest",
					config: { market: { conditionId: "condition" } },
				},
			};
			const row = {
				desiredEnabled: false,
				stopStatus: "confirmed",
				revision: 2,
				observation: { observedRevision: 2, status: "STOPPED" },
			};
			const portfolio = {
				overview: { account_kind: "paper", open_orders: 0 },
				facts: { orders: { status: "fresh", complete: true } },
			};
			const attempts = {
				billing_account_id: "account",
				mode: "paper",
				outcome: "all",
				since: "start",
				until: "end",
				completeness: { complete: true, attempts_missing_ledger_row: 0 },
				next_cursor: null,
				truncated: false,
				attempts: [
					{
						mode: "paper",
						market_id: "condition",
						algorithm: {
							availability: "observed",
							algorithm_version_id: "version",
							config_hash: "digest",
							input_snapshot_id: "snapshot",
						},
						decision: { outcome: "placed" },
						intended: {
							quotes: [
								{
									token_id: "token",
									side: "BUY",
									size_usdc: 5,
									limit_price: 0.5,
								},
							],
						},
						executed: {
							availability: "observed",
							order_id: "order",
							status: "canceled",
						},
					},
				],
			};
			const pnl = {
				billing_account_id: "account",
				mode: "paper",
				window_start: "start",
				window_end: "end",
				activity: { as_of_complete: true, execution_window_complete: true },
				orders: { placed: 1 },
			};
			const event = (event: string) =>
				JSON.stringify({
					event,
					env: "preview",
					buildSha: "build",
					order_id: "order",
					client_order_id: "client",
					status: "open",
					side: "BUY",
					size_usdc: 5,
					token_id: "token",
					limit_price: 0.5,
				});
			const log = {
				lines: [
					{ line: event("paper.place_order.complete") },
					{ line: event("paper.cancel_order.complete") },
				],
			};
			expect(
				reconcileEvidence(
					ctx,
					row,
					portfolio,
					attempts,
					pnl,
					log,
					"start",
					"end",
				).receiptStatus,
			).toBe("matched");
			expect(
				reconcileEvidence(
					ctx,
					row,
					portfolio,
					attempts,
					pnl,
					log,
					"start",
					"end",
				).stopPolicy,
			).toBe(stopPolicy);
			expect(
				reconcileEvidence(
					ctx,
					row,
					portfolio,
					attempts,
					pnl,
					{ lines: log.lines.slice(0, 1) },
					"start",
					"end",
				).receiptStatus,
			).toBeUndefined();
			expect(
				reconcileEvidence(
					ctx,
					row,
					{ overview: { account_kind: "paper", open_orders: 1 } },
					attempts,
					pnl,
					log,
					"start",
					"end",
				).receiptStatus,
			).toBeUndefined();
		},
	);
});
