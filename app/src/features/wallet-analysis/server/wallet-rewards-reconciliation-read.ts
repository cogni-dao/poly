// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/wallet-rewards-reconciliation-read`
 * Purpose: Tenant-scoped, SQL-aggregated reconciliation of persisted Polymarket
 *   Liquidity Rewards (`poly_wallet_rewards_payouts`) alongside trading P&L,
 *   orthogonal to `poly.algorithm-net-pnl@1` (task.1791071340).
 * Scope: Single read-only SQL query over the caller's tenant-scoped Drizzle
 *   transaction (`getAppDb()` under `withTenantScope` / `AgentGrantTransaction`).
 *   No HTTP, no venue calls, no mutation of `poly.algorithm-net-pnl@1`.
 * Invariants:
 *   - PAGE_LOAD_DB_ONLY: reads only `poly_wallet_rewards_{payouts,sync_state}`
 *     and `poly_copy_trade_fills`. Never calls Polymarket APIs.
 *   - AGGREGATE_IN_SQL (poly-wallet-reads-sql): Postgres attributes and sums
 *     atomic 6-dp payouts; zero raw payout or fill rows reach V8.
 *   - LIVE_ONLY_ATTRIBUTION: fills filter strictly to `mode = 'live'`, so paper
 *     fills never claim or poison live Liquidity Rewards attribution.
 *   - UNKNOWN_REFUSES: missing sync row, `window_start < synced_from`, or
 *     `window_end > synced_through` emits `source_complete: false` and
 *     `reconciled_net_usdc: null`.
 *   - ZERO_GAP: `sum(attributed) + rewards_unattributed_usdc === rewards_total_usdc`
 *     (`unexplained_gap_usdc === 0`).
 * Side-effects: DB read only.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/knowledge/poly-wallet-reads-sql,
 *   https://poly.cognidao.org/work/items/task.1791071340
 * @public
 */

import {
	polyCopyTradeFills,
	polyWalletRewardsPayouts,
	polyWalletRewardsSyncState,
} from "@cogni/db-schema";
import { type SQL, sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";

const STATEMENT_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;
const DEFAULT_LOOKBACK_DAYS = 30;
const LOWERCASE_WALLET_PATTERN = /^0x[0-9a-f]{40}$/;

export interface WalletRewardsReconciliationQuery {
	readonly billingAccountId: string;
	readonly walletAddress: string;
	readonly windowStart: Date;
	readonly windowEnd: Date;
	readonly lookbackDays?: number;
	/** Optional gross trading P&L before fees from the caller's P&L read (never mutates net-pnl@1). */
	readonly tradingGrossPnlUsdc?: number | null;
	/** Optional fees in USDC (subtracted from `tradingGrossPnlUsdc` when both supplied). */
	readonly feesUsdc?: number | null;
}

export interface WalletRewardsAlgorithmShare {
	readonly algorithm_id: string;
	readonly rewards_usdc: number;
	readonly payouts_count: number;
}

export interface WalletRewardsReconciliationResult {
	readonly billing_account_id: string;
	readonly wallet_address: string;
	readonly window_start: string;
	readonly window_end: string;
	readonly source_complete: boolean;
	readonly synced_from: string | null;
	readonly synced_through: string | null;
	readonly payouts_count: number;
	readonly trading_pnl_usdc: number | null;
	readonly fees_usdc: number | null;
	readonly rewards_attributed_usdc: number;
	readonly rewards_unattributed_usdc: number;
	readonly rewards_total_usdc: number;
	readonly unexplained_gap_usdc: number;
	readonly reconciled_net_usdc: number | null;
	readonly by_algorithm: readonly WalletRewardsAlgorithmShare[];
}

export interface RawWalletRewardsReconciliationRow {
	readonly has_sync_row: boolean;
	readonly synced_from: string | Date | null;
	readonly synced_through: string | Date | null;
	readonly payouts_count: number | string;
	readonly rewards_total_atomic: string | null;
	readonly rewards_attributed_atomic: string | null;
	readonly rewards_unattributed_atomic: string | null;
	readonly by_algorithm:
		| readonly {
				algorithm_id: string;
				rewards_atomic: string;
				payouts_count: number | string;
		  }[]
		| string
		| null;
}

function roundUsdc(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

function toAtomicBigInt(value: string | number | null | undefined): bigint {
	if (value === null || value === undefined) return 0n;
	const text = String(value).trim();
	return /^-?[0-9]+$/.test(text) ? BigInt(text) : 0n;
}

function atomicToUsd(atomic: bigint): number {
	return Number(atomic) / 1e6;
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value.toISOString();
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
	return (
		Array.isArray(result)
			? result
			: ((result as { rows?: unknown[] } | null)?.rows ?? [])
	) as Record<string, unknown>[];
}

export function walletRewardsReconciliationSelect(args: {
	billingAccountId: string;
	walletAddress: string;
	windowStart: Date;
	windowEnd: Date;
	lookbackStart: Date;
}): SQL {
	const p = polyWalletRewardsPayouts;
	const s = polyWalletRewardsSyncState;
	const f = polyCopyTradeFills;
	const start = sql`${args.windowStart.toISOString()}::timestamptz`;
	const end = sql`${args.windowEnd.toISOString()}::timestamptz`;
	const lookback = sql`${args.lookbackStart.toISOString()}::timestamptz`;

	return sql`
		WITH sync_row AS (
			SELECT ${s.syncedFrom} AS synced_from, ${s.syncedThrough} AS synced_through
			FROM ${s}
			WHERE ${s.billingAccountId} = ${args.billingAccountId}
				AND ${s.walletAddress} = ${args.walletAddress}
			LIMIT 1
		),
		owners AS (
			SELECT
				lower(COALESCE(
					NULLIF(${f.attributes}->>'condition_id', ''),
					regexp_replace(${f.marketId}, '^prediction-market:polymarket:', '')
				)) AS condition_id,
				CASE
					WHEN count(DISTINCT ${f.algorithmId}) = 1 THEN min(${f.algorithmId})
					ELSE NULL
				END AS owner_algorithm_id
			FROM ${f}
			WHERE ${f.billingAccountId} = ${args.billingAccountId}
				AND ${f.mode} = 'live'
				AND ${f.algorithmId} IS NOT NULL
				AND (${f.shares} > 0 OR ${f.status} IN ('filled', 'partial'))
				AND ${f.observedAt} >= ${lookback}
				AND ${f.observedAt} < ${end}
			GROUP BY 1
		),
		classified AS (
			SELECT
				p.usdc_atomic,
				CASE
					WHEN p.condition_id <> '' AND o.owner_algorithm_id IS NOT NULL
						THEN o.owner_algorithm_id
					ELSE NULL
				END AS attributed_algorithm_id
			FROM ${p} p
			LEFT JOIN owners o ON p.condition_id <> '' AND o.condition_id = p.condition_id
			WHERE p.billing_account_id = ${args.billingAccountId}
				AND p.wallet_address = ${args.walletAddress}
				AND p.paid_at >= ${start}
				AND p.paid_at < ${end}
		),
		per_algo AS (
			SELECT
				attributed_algorithm_id AS algorithm_id,
				sum(usdc_atomic)::text AS rewards_atomic,
				count(*)::int AS payouts_count
			FROM classified
			WHERE attributed_algorithm_id IS NOT NULL
			GROUP BY attributed_algorithm_id
			ORDER BY attributed_algorithm_id
		)
		SELECT
			EXISTS (SELECT 1 FROM sync_row) AS has_sync_row,
			(SELECT synced_from FROM sync_row) AS synced_from,
			(SELECT synced_through FROM sync_row) AS synced_through,
			(SELECT count(*)::int FROM classified) AS payouts_count,
			COALESCE((SELECT sum(usdc_atomic) FROM classified), 0)::text AS rewards_total_atomic,
			COALESCE((SELECT sum(usdc_atomic) FROM classified WHERE attributed_algorithm_id IS NOT NULL), 0)::text AS rewards_attributed_atomic,
			COALESCE((SELECT sum(usdc_atomic) FROM classified WHERE attributed_algorithm_id IS NULL), 0)::text AS rewards_unattributed_atomic,
			COALESCE((
				SELECT jsonb_agg(jsonb_build_object(
					'algorithm_id', algorithm_id,
					'rewards_atomic', rewards_atomic,
					'payouts_count', payouts_count
				) ORDER BY algorithm_id)
				FROM per_algo
			), '[]'::jsonb) AS by_algorithm
	`;
}

/** Pure composer: validates contiguous window coverage and enforces zero unexplained gap. */
export function composeWalletRewardsReconciliation(
	query: WalletRewardsReconciliationQuery,
	raw: RawWalletRewardsReconciliationRow,
): WalletRewardsReconciliationResult {
	const wallet = query.walletAddress.toLowerCase();
	const syncedFromIso = toIsoOrNull(raw.synced_from);
	const syncedThroughIso = toIsoOrNull(raw.synced_through);
	const startMs = query.windowStart.getTime();
	const endMs = query.windowEnd.getTime();
	const syncedFromMs = syncedFromIso !== null ? Date.parse(syncedFromIso) : NaN;
	const syncedThroughMs =
		syncedThroughIso !== null ? Date.parse(syncedThroughIso) : NaN;

	const sourceComplete =
		raw.has_sync_row === true &&
		Number.isFinite(syncedFromMs) &&
		Number.isFinite(syncedThroughMs) &&
		syncedFromMs <= startMs &&
		syncedThroughMs >= endMs;

	const totalAtomic = toAtomicBigInt(raw.rewards_total_atomic);
	const attributedAtomic = toAtomicBigInt(raw.rewards_attributed_atomic);
	const unattributedAtomic = toAtomicBigInt(raw.rewards_unattributed_atomic);

	const rawByAlgo =
		typeof raw.by_algorithm === "string"
			? (JSON.parse(
					raw.by_algorithm,
				) as RawWalletRewardsReconciliationRow["by_algorithm"])
			: raw.by_algorithm;
	const algoRows = Array.isArray(rawByAlgo) ? rawByAlgo : [];
	let byAlgoAtomicSum = 0n;
	const byAlgorithm: WalletRewardsAlgorithmShare[] = algoRows.map((entry) => {
		const atomic = toAtomicBigInt(entry.rewards_atomic);
		byAlgoAtomicSum += atomic;
		return {
			algorithm_id: String(entry.algorithm_id),
			rewards_usdc: atomicToUsd(atomic),
			payouts_count: Number(entry.payouts_count ?? 0),
		};
	});

	const effectiveAttributedAtomic =
		algoRows.length > 0 ? byAlgoAtomicSum : attributedAtomic;
	const unexplainedGapUsdc = atomicToUsd(
		totalAtomic - (effectiveAttributedAtomic + unattributedAtomic),
	);
	const rewardsTotalUsdc = atomicToUsd(totalAtomic);
	const rewardsAttributedUsdc = atomicToUsd(effectiveAttributedAtomic);
	const rewardsUnattributedUsdc = atomicToUsd(unattributedAtomic);

	const tradingGross =
		typeof query.tradingGrossPnlUsdc === "number" &&
		Number.isFinite(query.tradingGrossPnlUsdc)
			? query.tradingGrossPnlUsdc
			: null;
	const fees =
		typeof query.feesUsdc === "number" && Number.isFinite(query.feesUsdc)
			? query.feesUsdc
			: null;

	const reconciledNetUsdc =
		sourceComplete && tradingGross !== null && fees !== null
			? roundUsdc(tradingGross - fees + rewardsTotalUsdc)
			: null;

	return {
		billing_account_id: query.billingAccountId,
		wallet_address: wallet,
		window_start: query.windowStart.toISOString(),
		window_end: query.windowEnd.toISOString(),
		source_complete: sourceComplete,
		synced_from: syncedFromIso,
		synced_through: syncedThroughIso,
		payouts_count: Number(raw.payouts_count ?? 0),
		trading_pnl_usdc: tradingGross,
		fees_usdc: fees,
		rewards_attributed_usdc: rewardsAttributedUsdc,
		rewards_unattributed_usdc: rewardsUnattributedUsdc,
		rewards_total_usdc: rewardsTotalUsdc,
		unexplained_gap_usdc: unexplainedGapUsdc,
		reconciled_net_usdc: reconciledNetUsdc,
		by_algorithm: byAlgorithm,
	};
}

export async function readWalletRewardsReconciliation(
	tx: AgentGrantTransaction,
	query: WalletRewardsReconciliationQuery,
): Promise<WalletRewardsReconciliationResult> {
	const wallet = query.walletAddress.toLowerCase();
	if (!LOWERCASE_WALLET_PATTERN.test(wallet)) {
		throw new Error("wallet_rewards_reconciliation_invalid_wallet");
	}
	if (query.windowEnd.getTime() < query.windowStart.getTime()) {
		throw new Error("wallet_rewards_reconciliation_invalid_window");
	}
	const lookbackDays = query.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
	const lookbackStart = new Date(
		query.windowStart.getTime() - lookbackDays * DAY_MS,
	);
	await tx.execute(
		sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`),
	);
	const result = await tx.execute(
		walletRewardsReconciliationSelect({
			billingAccountId: query.billingAccountId,
			walletAddress: wallet,
			windowStart: query.windowStart,
			windowEnd: query.windowEnd,
			lookbackStart,
		}),
	);
	const row = rowsOf(result)[0] as unknown as
		| RawWalletRewardsReconciliationRow
		| undefined;
	if (!row) {
		return composeWalletRewardsReconciliation(query, {
			has_sync_row: false,
			synced_from: null,
			synced_through: null,
			payouts_count: 0,
			rewards_total_atomic: "0",
			rewards_attributed_atomic: "0",
			rewards_unattributed_atomic: "0",
			by_algorithm: [],
		});
	}
	return composeWalletRewardsReconciliation(query, row);
}
