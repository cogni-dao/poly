// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/wallet-rewards-sync.job`
 * Purpose: Leader-only scheduled sync job persisting public Polymarket Data API v2
 *   Liquidity Rewards (`type=REWARD`) payouts into `poly_wallet_rewards_payouts`
 *   and maintaining contiguous window watermarks in `poly_wallet_rewards_sync_state`
 *   (task.1791071340).
 * Scope: Wiring, cadence, and bounded per-wallet sync orchestration. Reuses the
 *   shared cursor-only fetcher from `@bootstrap/capabilities/wallet-rewards-activity`
 *   and SQL helpers from `@adapters/server/db/wallet-rewards-payouts`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started only on the job leader pod.
 *   - KIND_IS_THE_DISCRIMINATOR: targets come strictly from `kind = 'privy_live'`
 *     with `revoked_at IS NULL OR revoked_at >= now() - interval '7 days'`.
 *   - PUBLIC_DATA_ONLY: zero secrets or private keys sent to Data API v2.
 *   - CONTIGUOUS_WATERMARK: `synced_from`/`synced_through` advance only on a
 *     complete contiguous run; truncated/failed runs persist `last_cursor` and
 *     leave watermarks untouched. Bounded initial backfill sets `synced_from` so
 *     pre-backfill windows stay honestly `source_complete: false`.
 *   - UNREF_TIMERS / TICK_NO_OVERLAP / FAILURE_NEVER_CRASHES.
 * Side-effects: unref'd timers, bounded HTTPS GETs to data-api.polymarket.com,
 *   service-role writes to `poly_wallet_rewards_{payouts,sync_state}`, logs.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/work/items/task.1791071340
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { Sql } from "postgres";
import {
	type LiveRewardSyncTarget,
	listLiveRewardSyncTargets,
	type PersistRewardSyncBatchParams,
	persistRewardSyncBatch,
	type RewardSyncStateRow,
	readRewardSyncState,
} from "@/adapters/server/db/wallet-rewards-payouts";
import {
	buildRewardPayoutKey,
	fetchRewardActivityPages,
	toUsdcAtomic,
	WALLET_REWARDS_BUDGET,
} from "@/bootstrap/capabilities/wallet-rewards-activity";
import { failureFields } from "@/shared/observability/db-error-fields";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Check hourly so restarts catch missed `00:05Z` ticks while skipping already-fresh wallets. */
export const WALLET_REWARDS_SYNC_POLL_MS = HOUR_MS;
export const WALLET_REWARDS_SYNC_FIRST_DELAY_MS = 45_000;
export const WALLET_REWARDS_SYNC_INITIAL_LOOKBACK_DAYS = 90;
export const WALLET_REWARDS_SYNC_OVERLAP_MS = 2 * HOUR_MS;
export const WALLET_REWARDS_SYNC_BUDGET = {
	maxSourceCalls: 12,
	maxRows: 6_000,
	perCallTimeoutMs: 8_000,
	maxResponseBytes: WALLET_REWARDS_BUDGET.maxResponseBytes,
} as const;

export type WalletRewardsSyncStopFn = () => void;

export interface WalletRewardsSyncRunSummary {
	readonly targets: number;
	readonly synced: number;
	readonly skippedFresh: number;
	readonly truncated: number;
	readonly failed: number;
	readonly insertedPayouts: number;
}

export interface WalletRewardsSyncOnceDeps {
	readonly listTargets: () => Promise<readonly LiveRewardSyncTarget[]>;
	readonly readState: (
		target: LiveRewardSyncTarget,
	) => Promise<RewardSyncStateRow | null>;
	readonly persistBatch: (
		params: PersistRewardSyncBatchParams,
	) => Promise<{ readonly insertedCount: number }>;
	readonly logger: LoggerPort;
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
	readonly initialLookbackDays?: number;
	readonly overlapMs?: number;
	readonly maxSourceCalls?: number;
	readonly maxRows?: number;
	readonly perCallTimeoutMs?: number;
}

/** Most recent `00:05:00Z` boundary at or before `nowMs` (Polymarket pays near `00:00:07Z`). */
export function latestDailyRewardsCheckMs(nowMs: number): number {
	const d = new Date(nowMs);
	const todayUtc = Date.UTC(
		d.getUTCFullYear(),
		d.getUTCMonth(),
		d.getUTCDate(),
		0,
		5,
		0,
	);
	return nowMs >= todayUtc ? todayUtc : todayUtc - DAY_MS;
}

/** One bounded sync pass across all eligible `privy_live` wallets. */
export async function syncWalletRewardsOnce(
	deps: WalletRewardsSyncOnceDeps,
): Promise<WalletRewardsSyncRunSummary> {
	const nowMs = (deps.now ?? Date.now)();
	const nowDate = new Date(nowMs);
	const initialLookbackDays =
		deps.initialLookbackDays ?? WALLET_REWARDS_SYNC_INITIAL_LOOKBACK_DAYS;
	const overlapMs = deps.overlapMs ?? WALLET_REWARDS_SYNC_OVERLAP_MS;
	const maxSourceCalls =
		deps.maxSourceCalls ?? WALLET_REWARDS_SYNC_BUDGET.maxSourceCalls;
	const maxRows = deps.maxRows ?? WALLET_REWARDS_SYNC_BUDGET.maxRows;
	const perCallTimeoutMs =
		deps.perCallTimeoutMs ?? WALLET_REWARDS_SYNC_BUDGET.perCallTimeoutMs;
	const dailyCheckMs = latestDailyRewardsCheckMs(nowMs);

	const targets = await deps.listTargets();
	let synced = 0;
	let skippedFresh = 0;
	let truncated = 0;
	let failed = 0;
	let insertedPayouts = 0;

	for (const target of targets) {
		try {
			const state = await deps.readState(target);
			if (
				state?.sourceComplete &&
				state.syncedThrough !== null &&
				state.syncedThrough.getTime() >= dailyCheckMs
			) {
				skippedFresh += 1;
				continue;
			}

			const windowStartMs =
				state?.syncedThrough !== null && state?.syncedThrough !== undefined
					? Math.max(0, state.syncedThrough.getTime() - overlapMs)
					: Math.max(0, nowMs - initialLookbackDays * DAY_MS);
			const windowStart = new Date(windowStartMs);
			const windowEnd = nowDate;
			const queryStartSec = Math.max(0, Math.floor(windowStartMs / 1000));
			const queryEndSec = Math.max(queryStartSec, Math.ceil(nowMs / 1000));

			const fetched = await fetchRewardActivityPages({
				wallet: target.walletAddress,
				queryStartSec,
				queryEndSec,
				maxSourceCalls,
				maxRows,
				perCallTimeoutMs,
				maxResponseBytes: WALLET_REWARDS_SYNC_BUDGET.maxResponseBytes,
				...(deps.fetch ? { fetch: deps.fetch } : {}),
				failOnFallbackCollision: true,
			});

			if (!fetched.complete) {
				await deps.persistBatch({
					billingAccountId: target.billingAccountId,
					walletAddress: target.walletAddress,
					windowStart,
					windowEnd,
					status: "truncated",
					rowsScanned: fetched.scanned,
					lastCursor: fetched.lastCursor,
					payouts: [],
					observedAt: nowDate,
				});
				truncated += 1;
				deps.logger.warn(
					{
						event: "poly.wallet_rewards_sync.truncated",
						billing_account_id: target.billingAccountId,
						wallet_address: target.walletAddress,
						reason: fetched.reason,
						rows_scanned: fetched.scanned,
						pages: fetched.pages,
					},
					"wallet rewards sync truncated; watermark unchanged",
				);
				continue;
			}

			const payouts = fetched.rows
				.filter((row) => {
					const tsMs = row.timestamp * 1000;
					return tsMs >= windowStartMs && tsMs <= nowMs;
				})
				.map((row) => {
					const key = buildRewardPayoutKey(row);
					return {
						payoutKey: key.payoutKey,
						transactionHash: row.transaction_hash.toLowerCase(),
						logIndex: key.logIndex,
						externalId: key.externalId,
						conditionId: row.condition_id.toLowerCase(),
						paidAt: new Date(row.timestamp * 1000),
						usdcAtomic: toUsdcAtomic(row.usdc_size),
						sourcePayload: row as Record<string, unknown>,
					};
				});

			const { insertedCount } = await deps.persistBatch({
				billingAccountId: target.billingAccountId,
				walletAddress: target.walletAddress,
				windowStart,
				windowEnd,
				status: "complete",
				rowsScanned: fetched.scanned,
				lastCursor: null,
				payouts,
				observedAt: nowDate,
			});
			synced += 1;
			insertedPayouts += insertedCount;
			deps.logger.info(
				{
					event: "poly.wallet_rewards_sync.complete",
					billing_account_id: target.billingAccountId,
					wallet_address: target.walletAddress,
					rows_scanned: fetched.scanned,
					payouts_in_window: payouts.length,
					inserted_payouts: insertedCount,
					window_start: windowStart.toISOString(),
					window_end: windowEnd.toISOString(),
				},
				"wallet rewards sync complete",
			);
		} catch (err: unknown) {
			failed += 1;
			const fields = failureFields(err);
			await deps
				.persistBatch({
					billingAccountId: target.billingAccountId,
					walletAddress: target.walletAddress,
					windowStart: nowDate,
					windowEnd: nowDate,
					status: "failed",
					rowsScanned: 0,
					lastCursor: null,
					payouts: [],
					observedAt: nowDate,
				})
				.catch(() => {});
			deps.logger.warn(
				{
					event: "poly.wallet_rewards_sync.failed",
					billing_account_id: target.billingAccountId,
					wallet_address: target.walletAddress,
					error_code: fields.errorCode ?? fields.errorName,
				},
				"wallet rewards sync failed; watermark unchanged",
			);
		}
	}

	return {
		targets: targets.length,
		synced,
		skippedFresh,
		truncated,
		failed,
		insertedPayouts,
	};
}

export interface WalletRewardsSyncJobDeps {
	readonly sql: Sql;
	readonly logger: LoggerPort;
	readonly pollMs?: number;
	readonly firstDelayMs?: number;
	readonly fetch?: typeof fetch;
}

export function startWalletRewardsSyncJob(
	deps: WalletRewardsSyncJobDeps,
): WalletRewardsSyncStopFn {
	const pollMs = deps.pollMs ?? WALLET_REWARDS_SYNC_POLL_MS;
	const firstDelayMs = deps.firstDelayMs ?? WALLET_REWARDS_SYNC_FIRST_DELAY_MS;
	const log = deps.logger.child({ component: "wallet-rewards-sync-job" });
	let running = false;
	let stopped = false;

	async function tick(): Promise<void> {
		if (stopped || running) return;
		running = true;
		try {
			await syncWalletRewardsOnce({
				listTargets: () => listLiveRewardSyncTargets(deps.sql),
				readState: (target) => readRewardSyncState(deps.sql, target),
				persistBatch: (params) => persistRewardSyncBatch(deps.sql, params),
				logger: log,
				...(deps.fetch ? { fetch: deps.fetch } : {}),
			});
		} catch (err: unknown) {
			const fields = failureFields(err);
			log.warn(
				{
					event: "poly.wallet_rewards_sync.tick_failed",
					error_code: fields.errorCode ?? fields.errorName,
				},
				"wallet rewards sync tick failed",
			);
		} finally {
			running = false;
		}
	}

	const firstTimer = setTimeout(() => {
		void tick();
	}, firstDelayMs);
	firstTimer.unref?.();

	const interval = setInterval(() => {
		void tick();
	}, pollMs);
	interval.unref?.();

	return () => {
		stopped = true;
		clearTimeout(firstTimer);
		clearInterval(interval);
	};
}
