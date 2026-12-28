// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/settlement-control-handler`
 * Purpose: Account-scoped capability-plane read/write handlers for per-account
 *   on-chain settlement merge controls (`poly.account.settlement.v1` and
 *   `poly.account.settlement-apply.v1`, task.1791071379).
 * Scope: App-local handlers running inside `executeAccountRead` /
 *   `executeAccountWrite` tenant-scoped app-role transactions.
 * Invariants:
 *   - DEFAULT_OFF: absent control row reads as `merge_mode: "off"`,
 *     `merge_allow_pm_v2: true`, `merge_min_shares: 5`, `revision: 0`.
 *   - LIVE_ONLY: enabling `dry_run` or `live` requires an active `privy_live`
 *     wallet connection; paper-only accounts return `409 paper_account_unsupported`,
 *     accounts with no live wallet return `409 wallet_connection_missing`.
 *   - IDEMPOTENT_AND_OPTIMISTIC: `(billing_account_id, environment, idempotency_key)`
 *     replays identical `request_hash` and refuses mismatches with
 *     `409 idempotency_key_reused`; stale `expected_revision` returns
 *     `409 revision_conflict`.
 *   - ACCOUNT_IS_EXPLICIT: every query filters explicitly on `billing_account_id`
 *     and `environment`.
 * Side-effects: IO (Postgres reads/writes via injected app-role transaction).
 * Links: work/items/task.1791071379, https://poly.cognidao.org/knowledge/algorithm-account-lifecycle
 * @public
 */

import type {
	polyAccountReadSettlementOperation,
	polyAccountWriteSettlementOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { hashCanonical } from "@/features/algorithms";
import type { AccountReadHandler } from "./execute-account-read";
import type { AccountWriteHandler } from "./execute-account-write";

type ReadOutput = z.infer<typeof polyAccountReadSettlementOperation.output>;
type WriteInput = z.infer<typeof polyAccountWriteSettlementOperation.input>;
type WriteOutput = z.infer<typeof polyAccountWriteSettlementOperation.output>;

export const DEFAULT_SETTLEMENT_MERGE_MODE = "off" as const;
export const DEFAULT_SETTLEMENT_ALLOW_PM_V2 = true;
export const DEFAULT_SETTLEMENT_MIN_SHARES = 5;

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

function toIsoString(value: Date | string): string {
	return value instanceof Date
		? value.toISOString()
		: new Date(value).toISOString();
}

function canonicalSettlementRequestHash(input: WriteInput): string {
	return hashCanonical({
		billing_account_id: input.billing_account_id,
		expected_revision: input.expected_revision,
		merge_mode: input.merge_mode,
		merge_allow_pm_v2: input.merge_allow_pm_v2,
		merge_min_shares: input.merge_min_shares,
	});
}

type SettlementControlRow = {
	merge_mode: "off" | "dry_run" | "live";
	merge_allow_pm_v2: boolean;
	merge_min_shares: number;
	revision: number;
	updated_by_actor_kind: "user" | "agent";
	updated_by_actor_id: string;
	updated_at: Date | string;
};

type WalletPresenceRow = {
	has_live_wallet: boolean;
	has_paper_wallet: boolean;
};

type SettlementCommandRow = {
	request_hash: string;
	payload: WriteOutput;
};

export const settlementReadHandler =
	(environment: string): AccountReadHandler<unknown, ReadOutput> =>
	async (tx, _input, accountId) => {
		const [controlResult, walletResult] = await Promise.all([
			tx.execute(sql`
				SELECT
					merge_mode,
					merge_allow_pm_v2,
					merge_min_shares,
					revision,
					updated_by_actor_kind,
					updated_by_actor_id,
					updated_at
				FROM poly_account_settlement_controls
				WHERE billing_account_id = ${accountId}
					AND environment = ${environment}
				LIMIT 1
			`),
			tx.execute(sql`
				SELECT
					EXISTS (
						SELECT 1 FROM poly_wallet_connections
						WHERE billing_account_id = ${accountId}
							AND kind = 'privy_live'
							AND revoked_at IS NULL
					) AS has_live_wallet,
					EXISTS (
						SELECT 1 FROM poly_wallet_connections
						WHERE billing_account_id = ${accountId}
							AND kind = 'paper'
							AND revoked_at IS NULL
					) AS has_paper_wallet
			`),
		]);

		const row = rowsOf<SettlementControlRow>(controlResult)[0];
		const wallets = rowsOf<WalletPresenceRow>(walletResult)[0];
		const hasLiveWallet = Boolean(wallets?.has_live_wallet);
		const hasPaperWallet = Boolean(wallets?.has_paper_wallet);

		if (!row) {
			return {
				billing_account_id: accountId,
				environment,
				merge_mode: DEFAULT_SETTLEMENT_MERGE_MODE,
				merge_allow_pm_v2: DEFAULT_SETTLEMENT_ALLOW_PM_V2,
				merge_min_shares: DEFAULT_SETTLEMENT_MIN_SHARES,
				revision: 0,
				updated_by_actor_kind: null,
				updated_by_actor_id: null,
				updated_at: null,
				has_live_wallet: hasLiveWallet,
				has_paper_wallet: hasPaperWallet,
			};
		}

		return {
			billing_account_id: accountId,
			environment,
			merge_mode: row.merge_mode,
			merge_allow_pm_v2: Boolean(row.merge_allow_pm_v2),
			merge_min_shares: Number(row.merge_min_shares),
			revision: Number(row.revision),
			updated_by_actor_kind: row.updated_by_actor_kind,
			updated_by_actor_id: row.updated_by_actor_id,
			updated_at: toIsoString(row.updated_at),
			has_live_wallet: hasLiveWallet,
			has_paper_wallet: hasPaperWallet,
		};
	};

export const createSettlementApplyHandler =
	(
		environment: string | undefined,
	): AccountWriteHandler<WriteInput, WriteOutput> =>
	async (tx, input, context) => {
		if (!environment) throw new Error("deploy_environment_missing");
		const { accountId, principalId, access } = context;

		// Serialize concurrent settlement writes and wallet lifecycle checks per account.
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}))`);

		const reqHash = canonicalSettlementRequestHash(input);
		const priorResult = await tx.execute(sql`
			SELECT request_hash, payload
			FROM poly_account_settlement_commands
			WHERE billing_account_id = ${accountId}
				AND environment = ${environment}
				AND idempotency_key = ${input.idempotency_key}
			LIMIT 1
		`);
		const prior = rowsOf<SettlementCommandRow>(priorResult)[0];
		if (prior) {
			if (prior.request_hash === reqHash) {
				return { status: "ok", data: prior.payload };
			}
			return {
				status: "conflict",
				code: "idempotency_key_reused",
				message:
					"Idempotency key was already used for a different settlement request",
			};
		}

		if (input.merge_mode !== "off") {
			const walletResult = await tx.execute(sql`
				SELECT
					EXISTS (
						SELECT 1 FROM poly_wallet_connections
						WHERE billing_account_id = ${accountId}
							AND kind = 'privy_live'
							AND revoked_at IS NULL
					) AS has_live_wallet,
					EXISTS (
						SELECT 1 FROM poly_wallet_connections
						WHERE billing_account_id = ${accountId}
							AND kind = 'paper'
							AND revoked_at IS NULL
					) AS has_paper_wallet
			`);
			const wallets = rowsOf<WalletPresenceRow>(walletResult)[0];
			if (!wallets?.has_live_wallet) {
				if (wallets?.has_paper_wallet) {
					return {
						status: "conflict",
						code: "paper_account_unsupported",
						message:
							"On-chain merge settlement is live-only and unsupported on paper wallets",
					};
				}
				return {
					status: "conflict",
					code: "wallet_connection_missing",
					message:
						"Connect an active live trading wallet before enabling merge settlement",
				};
			}
		}

		const currentResult = await tx.execute(sql`
			SELECT revision
			FROM poly_account_settlement_controls
			WHERE billing_account_id = ${accountId}
				AND environment = ${environment}
			LIMIT 1
			FOR UPDATE
		`);
		const currentRow = rowsOf<{ revision: number }>(currentResult)[0];
		const currentRevision = currentRow ? Number(currentRow.revision) : 0;

		if (input.expected_revision !== currentRevision) {
			return {
				status: "conflict",
				code: "revision_conflict",
				message: "Refresh the settlement policy before changing it",
			};
		}

		const nextRevision = currentRevision + 1;
		const actorKind: "user" | "agent" =
			access.accessKind === "delegated" ? "agent" : "user";
		const grantId = access.grantId;

		const savedResult = currentRow
			? await tx.execute(sql`
					UPDATE poly_account_settlement_controls
					SET
						merge_mode = ${input.merge_mode},
						merge_allow_pm_v2 = ${input.merge_allow_pm_v2},
						merge_min_shares = ${input.merge_min_shares},
						revision = ${nextRevision},
						updated_by_actor_kind = ${actorKind},
						updated_by_actor_id = ${principalId},
						updated_at = now()
					WHERE billing_account_id = ${accountId}
						AND environment = ${environment}
						AND revision = ${currentRevision}
					RETURNING updated_at
				`)
			: await tx.execute(sql`
					INSERT INTO poly_account_settlement_controls (
						billing_account_id,
						environment,
						merge_mode,
						merge_allow_pm_v2,
						merge_min_shares,
						revision,
						updated_by_actor_kind,
						updated_by_actor_id,
						updated_at
					) VALUES (
						${accountId},
						${environment},
						${input.merge_mode},
						${input.merge_allow_pm_v2},
						${input.merge_min_shares},
						${nextRevision},
						${actorKind},
						${principalId},
						now()
					)
					ON CONFLICT (billing_account_id, environment) DO NOTHING
					RETURNING updated_at
				`);

		const saved = rowsOf<{ updated_at: Date | string }>(savedResult)[0];
		if (!saved) {
			return {
				status: "conflict",
				code: "revision_conflict",
				message: "Refresh the settlement policy before changing it",
			};
		}

		const output: WriteOutput = {
			billing_account_id: accountId,
			environment,
			merge_mode: input.merge_mode,
			merge_allow_pm_v2: input.merge_allow_pm_v2,
			merge_min_shares: input.merge_min_shares,
			revision: nextRevision,
			updated_by_actor_kind: actorKind,
			updated_by_actor_id: principalId,
			updated_at: toIsoString(saved.updated_at),
		};

		await tx.execute(sql`
			INSERT INTO poly_account_settlement_commands (
				billing_account_id,
				environment,
				idempotency_key,
				request_hash,
				revision_after,
				payload,
				actor_kind,
				actor_id,
				grant_id
			) VALUES (
				${accountId},
				${environment},
				${input.idempotency_key},
				${reqHash},
				${nextRevision},
				${JSON.stringify(output)}::jsonb,
				${actorKind},
				${principalId},
				${grantId ? sql`${grantId}::uuid` : sql`NULL`}
			)
		`);

		return { status: "ok", data: output };
	};
