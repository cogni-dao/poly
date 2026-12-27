// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import {
	createSettlementApplyHandler,
	DEFAULT_SETTLEMENT_ALLOW_PM_V2,
	DEFAULT_SETTLEMENT_MERGE_MODE,
	DEFAULT_SETTLEMENT_MIN_SHARES,
	settlementReadHandler,
} from "@/features/capability-plane/settlement-control-handler";

type MockControlRow = {
	merge_mode: "off" | "dry_run" | "live";
	merge_allow_pm_v2: boolean;
	merge_min_shares: number;
	revision: number;
	updated_by_actor_kind: "user" | "agent";
	updated_by_actor_id: string;
	updated_at: Date;
};

type MockCommandRow = {
	request_hash: string;
	payload: Record<string, unknown>;
	revision_after: number;
	actor_kind: "user" | "agent";
	actor_id: string;
	grant_id: string | null;
};

function isSqlChunk(c: unknown): c is { queryChunks: unknown[] } {
	return Boolean(c && typeof c === "object" && "queryChunks" in c);
}

function isStringChunk(c: unknown): c is { value: string[] } {
	return Boolean(
		c &&
			typeof c === "object" &&
			"value" in c &&
			Array.isArray((c as { value: unknown }).value),
	);
}

function queryTextOf(query: unknown): string {
	if (!isSqlChunk(query)) return "";
	return query.queryChunks
		.map((c) => {
			if (isStringChunk(c)) return c.value.join("");
			if (isSqlChunk(c)) return queryTextOf(c);
			return "?";
		})
		.join("");
}

function queryParamsOf(query: unknown): unknown[] {
	if (!isSqlChunk(query)) return [];
	const params: unknown[] = [];
	for (const c of query.queryChunks) {
		if (isStringChunk(c)) continue;
		if (isSqlChunk(c)) {
			params.push(...queryParamsOf(c));
			continue;
		}
		params.push(c);
	}
	return params;
}

function makeFakeTx(opts: {
	hasLiveWallet: boolean;
	hasPaperWallet: boolean;
	control?: MockControlRow | null;
	commands?: Map<string, MockCommandRow>;
}) {
	let control: MockControlRow | null = opts.control ?? null;
	const commands = opts.commands ?? new Map<string, MockCommandRow>();
	const executed: string[] = [];

	const execute = vi.fn(async (query: unknown) => {
		const text = queryTextOf(query).replace(/\s+/g, " ").trim().toLowerCase();
		const params = queryParamsOf(query);
		executed.push(text);

		if (text.includes("pg_advisory_xact_lock")) {
			return [];
		}
		if (
			text.includes("from poly_wallet_connections") &&
			text.includes("has_live_wallet")
		) {
			return [
				{
					has_live_wallet: opts.hasLiveWallet,
					has_paper_wallet: opts.hasPaperWallet,
				},
			];
		}
		if (
			text.includes("from poly_account_settlement_commands") &&
			text.startsWith("select")
		) {
			const key = String(params[params.length - 1]);
			const hit = commands.get(key);
			return hit ? [hit] : [];
		}
		if (
			text.includes("from poly_account_settlement_controls") &&
			text.startsWith("select")
		) {
			return control ? [control] : [];
		}
		if (text.startsWith("insert into poly_account_settlement_controls")) {
			const updatedAt = new Date("2026-12-27T20:00:00.000Z");
			if (control) return [];
			control = {
				merge_mode: params[2] as MockControlRow["merge_mode"],
				merge_allow_pm_v2: Boolean(params[3]),
				merge_min_shares: Number(params[4]),
				revision: Number(params[5]),
				updated_by_actor_kind: params[6] as "user" | "agent",
				updated_by_actor_id: String(params[7]),
				updated_at: updatedAt,
			};
			return [{ updated_at: updatedAt }];
		}
		if (text.startsWith("update poly_account_settlement_controls")) {
			const updatedAt = new Date("2026-12-27T20:05:00.000Z");
			if (!control || control.revision !== Number(params[params.length - 1])) {
				return [];
			}
			control = {
				merge_mode: params[0] as MockControlRow["merge_mode"],
				merge_allow_pm_v2: Boolean(params[1]),
				merge_min_shares: Number(params[2]),
				revision: Number(params[3]),
				updated_by_actor_kind: params[4] as "user" | "agent",
				updated_by_actor_id: String(params[5]),
				updated_at: updatedAt,
			};
			return [{ updated_at: updatedAt }];
		}
		if (text.startsWith("insert into poly_account_settlement_commands")) {
			const key = String(params[2]);
			const payload = JSON.parse(String(params[5])) as Record<string, unknown>;
			commands.set(key, {
				request_hash: String(params[3]),
				revision_after: Number(params[4]),
				payload,
				actor_kind: params[6] as "user" | "agent",
				actor_id: String(params[7]),
				grant_id:
					text.includes("::uuid") && typeof params[8] === "string"
						? params[8]
						: null,
			});
			return [];
		}
		throw new Error(`unexpected SQL in fake tx: ${text}`);
	});

	return {
		tx: { execute } as unknown as AgentGrantTransaction,
		getControl: () => control,
		commands,
		executed,
		execute,
	};
}

describe("settlement-control-handler", () => {
	const accountId = "2aa53f4c-0000-0000-0000-000000000001";
	const env = "production";
	const grantUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

	it("returns default off policy when no control row exists", async () => {
		const fake = makeFakeTx({ hasLiveWallet: true, hasPaperWallet: false });
		const res = await settlementReadHandler(env)(fake.tx, {}, accountId);
		expect(res).toEqual({
			billing_account_id: accountId,
			environment: env,
			merge_mode: DEFAULT_SETTLEMENT_MERGE_MODE,
			merge_allow_pm_v2: DEFAULT_SETTLEMENT_ALLOW_PM_V2,
			merge_min_shares: DEFAULT_SETTLEMENT_MIN_SHARES,
			revision: 0,
			updated_by_actor_kind: null,
			updated_by_actor_id: null,
			updated_at: null,
			has_live_wallet: true,
			has_paper_wallet: false,
		});
	});

	it("refuses paper-only account with paper_account_unsupported for dry_run and live", async () => {
		for (const mergeMode of ["dry_run", "live"] as const) {
			const fake = makeFakeTx({ hasLiveWallet: false, hasPaperWallet: true });
			const res = await createSettlementApplyHandler(env)(
				fake.tx,
				{
					billing_account_id: accountId,
					expected_revision: 0,
					idempotency_key: `paper-${mergeMode}`,
					merge_mode: mergeMode,
					merge_allow_pm_v2: true,
					merge_min_shares: 5,
				},
				{
					accountId,
					principalId: "user-1",
					access: { accessKind: "owner", grantId: null },
				},
			);
			expect(res).toMatchObject({
				status: "conflict",
				code: "paper_account_unsupported",
			});
			expect(fake.getControl()).toBeNull();
		}
	});

	it("refuses wallet-less account with wallet_connection_missing for non-off modes", async () => {
		const fake = makeFakeTx({ hasLiveWallet: false, hasPaperWallet: false });
		const res = await createSettlementApplyHandler(env)(
			fake.tx,
			{
				billing_account_id: accountId,
				expected_revision: 0,
				idempotency_key: "missing-wallet-1",
				merge_mode: "dry_run",
				merge_allow_pm_v2: true,
				merge_min_shares: 5,
			},
			{
				accountId,
				principalId: "user-1",
				access: { accessKind: "owner", grantId: null },
			},
		);
		expect(res).toMatchObject({
			status: "conflict",
			code: "wallet_connection_missing",
		});
	});

	it("allows dual-wallet account (both live and paper active) via EXISTS check", async () => {
		const fake = makeFakeTx({ hasLiveWallet: true, hasPaperWallet: true });
		const res = await createSettlementApplyHandler(env)(
			fake.tx,
			{
				billing_account_id: accountId,
				expected_revision: 0,
				idempotency_key: "dual-wallet-1",
				merge_mode: "dry_run",
				merge_allow_pm_v2: true,
				merge_min_shares: 5,
			},
			{
				accountId,
				principalId: "agent-1",
				access: { accessKind: "delegated", grantId: grantUuid },
			},
		);
		expect(res.status).toBe("ok");
		if (res.status === "ok") {
			expect(res.data).toMatchObject({
				billing_account_id: accountId,
				environment: env,
				merge_mode: "dry_run",
				merge_allow_pm_v2: true,
				merge_min_shares: 5,
				revision: 1,
				updated_by_actor_kind: "agent",
				updated_by_actor_id: "agent-1",
			});
		}
		expect(fake.commands.get("dual-wallet-1")).toMatchObject({
			actor_kind: "agent",
			actor_id: "agent-1",
			grant_id: grantUuid,
			revision_after: 1,
		});
	});

	it("handles idempotency replay, mismatch conflict, and revision_conflict", async () => {
		const fake = makeFakeTx({ hasLiveWallet: true, hasPaperWallet: false });
		const handler = createSettlementApplyHandler(env);
		const ctx = {
			accountId,
			principalId: "user-1",
			access: { accessKind: "owner" as const, grantId: null },
		};
		const input = {
			billing_account_id: accountId,
			expected_revision: 0,
			idempotency_key: "idem-1",
			merge_mode: "dry_run" as const,
			merge_allow_pm_v2: true,
			merge_min_shares: 5,
		};

		const first = await handler(fake.tx, input, ctx);
		expect(first.status).toBe("ok");

		// Exact replay returns stored result with same revision.
		const replay = await handler(fake.tx, input, ctx);
		expect(replay).toEqual(first);

		// Different payload with same key fails closed.
		const mismatch = await handler(
			fake.tx,
			{ ...input, merge_mode: "live" },
			ctx,
		);
		expect(mismatch).toMatchObject({
			status: "conflict",
			code: "idempotency_key_reused",
		});

		// Stale expected_revision fails closed with revision_conflict.
		const stale = await handler(
			fake.tx,
			{ ...input, idempotency_key: "idem-2", expected_revision: 0 },
			ctx,
		);
		expect(stale).toMatchObject({
			status: "conflict",
			code: "revision_conflict",
		});

		// Matching expected_revision updates cleanly.
		const updated = await handler(
			fake.tx,
			{
				...input,
				idempotency_key: "idem-3",
				expected_revision: 1,
				merge_mode: "live",
				merge_min_shares: 10,
			},
			ctx,
		);
		expect(updated.status).toBe("ok");
		if (updated.status === "ok") {
			expect(updated.data.revision).toBe(2);
			expect(updated.data.merge_mode).toBe("live");
			expect(updated.data.merge_min_shares).toBe(10);
			expect(updated.data.updated_by_actor_kind).toBe("user");
		}
	});
});
