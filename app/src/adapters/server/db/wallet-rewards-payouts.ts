// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/wallet-rewards-payouts`
 * Purpose: Service-role DB adapter for `poly_wallet_rewards_payouts` and
 *   `poly_wallet_rewards_sync_state` (task.1791071340).
 * Scope: Bounded SQL helpers over `postgres.js` `Sql`. No HTTP or scheduling.
 * Invariants:
 *   - SET_LOCAL_IN_TX: sync-job reads and writes run inside `sql.begin(...)` after
 *     `SET LOCAL statement_timeout`; `readAttributedRewardsIncome` runs outside
 *     `maker-read-gate` on `service_read` as one auto-commit `SELECT` bounded by
 *     `service_read`'s connection `statement_timeout` and stall watchdog (`bug.5382`).
 *   - KIND_IS_THE_DISCRIMINATOR: sync target selection filters strictly on
 *     `poly_wallet_connections.kind = 'privy_live'`, never nullable columns.
 *   - CONTIGUOUS_WATERMARK: `synced_from` and `synced_through` move only when
 *     `last_run_status = 'complete'` and the synced window touches or overlaps
 *     the existing range; failed/truncated runs preserve prior watermarks.
 *   - LIVE_ONLY_ATTRIBUTION: guard income lookup filters `poly_copy_trade_fills`
 *     to `mode = 'live'` and scopes payouts to `(billing_account_id, wallet_address)`
 *     plus unambiguous single-`algorithm_id` `condition_id` ownership.
 * Side-effects: DB reads/writes.
 * Links: packages/db-schema/src/wallet-rewards.ts,
 *   https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/work/items/task.1791071340
 * @public
 */

import type { Sql } from "postgres";

const LOWERCASE_WALLET_PATTERN = /^0x[0-9a-f]{40}$/;
const LOOKBACK_DAYS = 30;
const REVOKED_TAIL_DAYS = 7;

export type RewardSyncRunStatus = "complete" | "truncated" | "failed";

export interface LiveRewardSyncTarget {
	readonly billingAccountId: string;
	readonly walletAddress: string;
}

export interface RewardSyncStateRow {
	readonly billingAccountId: string;
	readonly walletAddress: string;
	readonly syncedFrom: Date | null;
	readonly syncedThrough: Date | null;
	readonly lastCursor: string | null;
	readonly lastRunStatus: RewardSyncRunStatus;
	readonly lastCompleteAt: Date | null;
	readonly sourceComplete: boolean;
	readonly rowsScanned: number;
	readonly updatedAt: Date;
}

export interface RewardPayoutInsertRow {
	readonly payoutKey: string;
	readonly transactionHash: string;
	readonly logIndex: number | null;
	readonly externalId: string | null;
	readonly conditionId: string;
	readonly paidAt: Date;
	readonly usdcAtomic: bigint;
	readonly sourcePayload: Record<string, unknown>;
}

export interface AttributedRewardsIncomeResult {
	readonly hasSyncRow: boolean;
	readonly totalUsd: number;
	readonly nightUsd: number;
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
	(Array.isArray(result)
		? result
		: ((result as { rows?: unknown[] } | null)?.rows ?? [])) as Record<
		string,
		unknown
	>[];

function toNullableDate(value: unknown): Date | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value;
	const ms = Date.parse(String(value));
	return Number.isFinite(ms) ? new Date(ms) : null;
}

function toAtomicBigInt(value: unknown): bigint {
	if (typeof value === "bigint") return value;
	if (typeof value === "number" && Number.isSafeInteger(value)) {
		return BigInt(value);
	}
	const text = String(value ?? "0").trim();
	return /^-?[0-9]+$/.test(text) ? BigInt(text) : 0n;
}

function atomicToUsd(atomic: bigint): number {
	return Number(atomic) / 1e6;
}

/**
 * Selects active `privy_live` wallets plus a bounded 7-day post-revoke tail
 * so daily `00:00:07Z` Liquidity Rewards earned before revocation settle cleanly.
 */
export async function listLiveRewardSyncTargets(
	sql: Sql,
): Promise<readonly LiveRewardSyncTarget[]> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '5s'");
		const result = await tx.unsafe(
			`
SELECT DISTINCT
	billing_account_id,
	lower(coalesce(funder_address, address)) AS wallet_address
FROM poly_wallet_connections
WHERE kind = 'privy_live'
	AND (revoked_at IS NULL OR revoked_at >= now() - ($1::int * interval '1 day'))
	AND lower(coalesce(funder_address, address)) ~ '^0x[0-9a-f]{40}$'
ORDER BY billing_account_id, wallet_address
`,
			[REVOKED_TAIL_DAYS],
		);
		return rowsOf(result).map((row) => ({
			billingAccountId: String(row.billing_account_id),
			walletAddress: String(row.wallet_address),
		}));
	});
}

export async function readRewardSyncState(
	sql: Sql,
	target: LiveRewardSyncTarget,
): Promise<RewardSyncStateRow | null> {
	const wallet = target.walletAddress.toLowerCase();
	if (!LOWERCASE_WALLET_PATTERN.test(wallet)) return null;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const result = await tx.unsafe(
			`
SELECT
	billing_account_id,
	wallet_address,
	synced_from,
	synced_through,
	last_cursor,
	last_run_status,
	last_complete_at,
	source_complete,
	rows_scanned,
	updated_at
FROM poly_wallet_rewards_sync_state
WHERE billing_account_id = $1::text
	AND wallet_address = $2::text
LIMIT 1
`,
			[target.billingAccountId, wallet],
		);
		const row = rowsOf(result)[0];
		if (!row) return null;
		return {
			billingAccountId: String(row.billing_account_id),
			walletAddress: String(row.wallet_address),
			syncedFrom: toNullableDate(row.synced_from),
			syncedThrough: toNullableDate(row.synced_through),
			lastCursor:
				row.last_cursor === null || row.last_cursor === undefined
					? null
					: String(row.last_cursor),
			lastRunStatus: String(row.last_run_status) as RewardSyncRunStatus,
			lastCompleteAt: toNullableDate(row.last_complete_at),
			sourceComplete: row.source_complete === true,
			rowsScanned: Number(row.rows_scanned ?? 0),
			updatedAt: toNullableDate(row.updated_at) ?? new Date(0),
		};
	});
}

export interface PersistRewardSyncBatchParams {
	readonly billingAccountId: string;
	readonly walletAddress: string;
	readonly windowStart: Date;
	readonly windowEnd: Date;
	readonly status: RewardSyncRunStatus;
	readonly rowsScanned: number;
	readonly lastCursor: string | null;
	readonly payouts: readonly RewardPayoutInsertRow[];
	readonly observedAt?: Date;
}

/**
 * Atomically upserts payout rows (`ON CONFLICT DO NOTHING`) and updates the
 * wallet's contiguous watermark (`synced_from`/`synced_through` move only when
 * `status === 'complete'` and the window touches or overlaps prior coverage).
 */
export async function persistRewardSyncBatch(
	sql: Sql,
	params: PersistRewardSyncBatchParams,
): Promise<{ readonly insertedCount: number }> {
	const wallet = params.walletAddress.toLowerCase();
	if (!LOWERCASE_WALLET_PATTERN.test(wallet)) {
		throw new Error("wallet_rewards_invalid_wallet");
	}
	const observedAt = params.observedAt ?? new Date();
	const rowsScanned = Math.max(0, Math.trunc(params.rowsScanned));

	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '5s'");
		let insertedCount = 0;
		for (const p of params.payouts) {
			if (p.usdcAtomic < 0n) {
				throw new Error("wallet_rewards_negative_atomic");
			}
			const res = await tx.unsafe(
				`
INSERT INTO poly_wallet_rewards_payouts (
	billing_account_id,
	wallet_address,
	payout_key,
	transaction_hash,
	log_index,
	external_id,
	condition_id,
	paid_at,
	usdc_atomic,
	source_payload,
	observed_at
) VALUES (
	$1::text, $2::text, $3::text, $4::text, $5::integer,
	$6::text, $7::text, $8::timestamptz, $9::bigint, $10::jsonb, $11::timestamptz
)
ON CONFLICT (billing_account_id, wallet_address, payout_key) DO NOTHING
`,
				[
					params.billingAccountId,
					wallet,
					p.payoutKey,
					p.transactionHash.toLowerCase(),
					p.logIndex,
					p.externalId,
					p.conditionId.toLowerCase(),
					p.paidAt.toISOString(),
					p.usdcAtomic.toString(),
					JSON.stringify(p.sourcePayload),
					observedAt.toISOString(),
				],
			);
			const count = Number(
				(res as unknown as { count?: number | null })?.count ?? 0,
			);
			if (Number.isFinite(count) && count > 0) insertedCount += count;
		}

		if (params.status === "complete") {
			await tx.unsafe(
				`
INSERT INTO poly_wallet_rewards_sync_state (
	billing_account_id,
	wallet_address,
	synced_from,
	synced_through,
	last_cursor,
	last_run_status,
	last_complete_at,
	source_complete,
	rows_scanned,
	updated_at
) VALUES (
	$1::text, $2::text, $3::timestamptz, $4::timestamptz, NULL,
	'complete', $5::timestamptz, true, $6::integer, $5::timestamptz
)
ON CONFLICT (billing_account_id, wallet_address) DO UPDATE SET
	synced_from = CASE
		WHEN poly_wallet_rewards_sync_state.synced_from IS NULL THEN EXCLUDED.synced_from
		WHEN EXCLUDED.synced_from <= poly_wallet_rewards_sync_state.synced_from
			AND EXCLUDED.synced_through >= poly_wallet_rewards_sync_state.synced_from
			THEN EXCLUDED.synced_from
		ELSE poly_wallet_rewards_sync_state.synced_from
	END,
	synced_through = CASE
		WHEN poly_wallet_rewards_sync_state.synced_through IS NULL THEN EXCLUDED.synced_through
		WHEN EXCLUDED.synced_from <= poly_wallet_rewards_sync_state.synced_through
			AND EXCLUDED.synced_through >= poly_wallet_rewards_sync_state.synced_through
			THEN EXCLUDED.synced_through
		ELSE poly_wallet_rewards_sync_state.synced_through
	END,
	last_cursor = NULL,
	last_run_status = 'complete',
	last_complete_at = EXCLUDED.last_complete_at,
	source_complete = true,
	rows_scanned = EXCLUDED.rows_scanned,
	updated_at = EXCLUDED.updated_at
`,
				[
					params.billingAccountId,
					wallet,
					params.windowStart.toISOString(),
					params.windowEnd.toISOString(),
					observedAt.toISOString(),
					rowsScanned,
				],
			);
		} else {
			await tx.unsafe(
				`
INSERT INTO poly_wallet_rewards_sync_state (
	billing_account_id,
	wallet_address,
	synced_from,
	synced_through,
	last_cursor,
	last_run_status,
	last_complete_at,
	source_complete,
	rows_scanned,
	updated_at
) VALUES (
	$1::text, $2::text, NULL, NULL, $3::text,
	$4::text, NULL, false, $5::integer, $6::timestamptz
)
ON CONFLICT (billing_account_id, wallet_address) DO UPDATE SET
	last_cursor = EXCLUDED.last_cursor,
	last_run_status = EXCLUDED.last_run_status,
	source_complete = false,
	rows_scanned = EXCLUDED.rows_scanned,
	updated_at = EXCLUDED.updated_at
`,
				[
					params.billingAccountId,
					wallet,
					params.lastCursor,
					params.status,
					rowsScanned,
					observedAt.toISOString(),
				],
			);
		}
		return { insertedCount };
	});
}

/**
 * Guard DB read: returns only verified `REWARD` payouts attributed unambiguously
 * to one `algorithm_id` on `(billing_account_id, wallet_address)` using `mode = 'live'`
 * fills. A missing sync row (such as a paper account) returns `{ hasSyncRow: false, 0, 0 }`.
 */
export async function readAttributedRewardsIncome(
	sql: Sql,
	args: {
		readonly billingAccountId: string;
		readonly walletAddress: string;
		readonly algorithmId: string;
		readonly since: Date;
		readonly nightSince: Date;
		readonly now?: Date;
	},
): Promise<AttributedRewardsIncomeResult> {
	const wallet = args.walletAddress.toLowerCase();
	if (!LOWERCASE_WALLET_PATTERN.test(wallet)) {
		return { hasSyncRow: false, totalUsd: 0, nightUsd: 0 };
	}
	const nowIso = (args.now ?? new Date()).toISOString();
	const lookbackStartIso = new Date(
		args.since.getTime() - LOOKBACK_DAYS * 86_400_000,
	).toISOString();

	const result = await sql.unsafe(
		`
WITH sync_row AS (
	SELECT 1 AS present
	FROM poly_wallet_rewards_sync_state
	WHERE billing_account_id = $1::text
		AND wallet_address = $2::text
	LIMIT 1
),
owners AS (
	SELECT
		lower(COALESCE(
			NULLIF(attributes->>'condition_id', ''),
			regexp_replace(market_id, '^prediction-market:polymarket:', '')
		)) AS condition_id,
		CASE
			WHEN count(DISTINCT algorithm_id) = 1 THEN min(algorithm_id)
			ELSE NULL
		END AS owner_algorithm_id
	FROM poly_copy_trade_fills
	WHERE billing_account_id = $1::text
		AND mode = 'live'
		AND algorithm_id IS NOT NULL
		AND (shares > 0 OR status IN ('filled', 'partial'))
		AND observed_at >= $6::timestamptz
		AND observed_at <= $7::timestamptz
	GROUP BY 1
),
matched AS (
	SELECT
		p.paid_at,
		p.usdc_atomic
	FROM poly_wallet_rewards_payouts p
	INNER JOIN owners o
		ON p.condition_id <> ''
		AND o.condition_id = p.condition_id
		AND o.owner_algorithm_id = $3::text
	WHERE p.billing_account_id = $1::text
		AND p.wallet_address = $2::text
		AND p.paid_at >= $4::timestamptz
		AND p.paid_at <= $7::timestamptz
)
SELECT
	EXISTS (SELECT 1 FROM sync_row) AS has_sync_row,
	COALESCE(sum(usdc_atomic), 0)::text AS total_atomic,
	COALESCE(sum(usdc_atomic) FILTER (WHERE paid_at >= $5::timestamptz), 0)::text AS night_atomic
FROM matched
`,
		[
			args.billingAccountId,
			wallet,
			args.algorithmId,
			args.since.toISOString(),
			args.nightSince.toISOString(),
			lookbackStartIso,
			nowIso,
		],
	);
	const row = rowsOf(result)[0];
	if (row?.has_sync_row !== true) {
		return { hasSyncRow: false, totalUsd: 0, nightUsd: 0 };
	}
	return {
		hasSyncRow: true,
		totalUsd: atomicToUsd(toAtomicBigInt(row.total_atomic)),
		nightUsd: atomicToUsd(toAtomicBigInt(row.night_atomic)),
	};
}
