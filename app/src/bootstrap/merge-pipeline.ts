// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/merge-pipeline`
 * Purpose: Construct + start the live-only CTF and Protocol V2 (`pm_v2`)
 *   `mergePositions` / `Router.merge` workers and 60s matched-pair scanner for
 *   every active `privy_live` account (task.1791071379). Runtime behavior is
 *   controlled dynamically per account via `poly_account_settlement_controls`
 *   (`getAccountPolicy`), default `'off'` with zero restarts required.
 * Scope: Multi-tenant live-only (`kind = 'privy_live' AND revoked_at IS NULL`).
 * Invariants:
 *   - DEFAULT_OFF: absent settlement control row returns `mergeMode: "off"`.
 *     Both `MergeWorker.drainOnePending()` and `enqueueMatchedPairsForAccount()`
 *     return immediately with zero claims and zero RPC/API calls when `'off'`.
 *   - LIVE_ONLY: paper wallets never start on-chain merge workers.
 *   - V2_OUTCOME_FROM_CLOB: `pm_v2` resolution checks `poly_market_outcomes`
 *     then CLOB `/markets/{conditionId}` `closed`/`winner`; never calls
 *     `NegRiskModule.getResult`.
 *   - SYNC_AND_PENDING_GUARDS: `hasFreshAccountSync` verifies
 *     `poly_wallet_balance_snapshots` (`status = 'ok'`, `observed_at >= now() - 5 minutes`);
 *     `hasOpenPendingFills` reuses `unresolvedOrder` on `poly_copy_trade_fills`.
 * Side-effects: IO (DB reads at boot + periodic scans, Polygon RPC when enabled).
 * Links: work/items/task.1791071364, work/items/task.1791071379,
 *   https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption
 * @public
 */

import { polyCopyTradeFills } from "@cogni/db-schema/copy-trade";
import { polyWalletConnections } from "@cogni/poly-db-schema";
import { PolymarketClobPublicClient } from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	PolyTraderSigningContext,
	PolyTraderWalletPort,
} from "@cogni/poly-wallet";
import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { Logger } from "pino";
import {
	type Account,
	createPublicClient,
	createWalletClient,
	http,
	type WalletClient,
} from "viem";
import { polygon } from "viem/chains";

import type { Database } from "@/adapters/server/db/client";
import { DrizzleMergeJobsAdapter } from "@/adapters/server/merge";
import {
	DEFAULT_SETTLEMENT_ALLOW_PM_V2,
	DEFAULT_SETTLEMENT_MERGE_MODE,
	DEFAULT_SETTLEMENT_MIN_SHARES,
} from "@/features/capability-plane/settlement-control-handler";
import {
	type AccountMergePolicy,
	enqueueMatchedPairsForAccount,
	type MergeDispatchInput,
	MergeWorker,
} from "@/features/merge";
import type { ConfirmedMergeJob } from "@/features/trading/merge-lot-reduction";
import type { MergeJobsPort } from "@/ports";
import {
	polyAccountSettlementControls,
	polyMarketOutcomes,
	polyMergeJobs,
	polyWalletBalanceSnapshots,
} from "@/shared/db";
import {
	normalizedMarketConditionSql,
	notPositionTerminal,
	unresolvedOrder,
} from "@/shared/db/order-ledger-predicates";
import { createOfficialDepositWalletMergeFactory } from "./poly-trader-wallet";

const MERGE_POLL_INTERVAL_MS = 10 * 60 * 1000;
const MERGE_WORKER_DRAIN_INTERVAL_MS = 15_000;
const MERGE_SCAN_INTERVAL_MS = 60_000;
const BALANCE_FRESHNESS_INTERVAL = "5 minutes";

export interface MergePipelineHandles {
	readonly mergeJobs: MergeJobsPort;
	readonly funderAddress: `0x${string}`;
	readonly billingAccountId: string;
	readonly wakeWorker: () => void;
	readonly stop: () => void;
}

export interface StartMergePipelineDeps {
	readonly serviceDb: Database;
	readonly walletPort: PolyTraderWalletPort;
	readonly polygonRpcUrl: string;
	readonly environment: string | undefined;
	readonly log: Logger;
	readonly finalityBlocks?: bigint;
	readonly tickIntervalMs?: number;
	readonly scanIntervalMs?: number;
}

async function readConfirmedMergeJobs(
	serviceDb: Database,
	billingAccountId: string,
	conditionIds: readonly string[],
): Promise<Map<string, ConfirmedMergeJob[]>> {
	const uniqueConds = [
		...new Set(conditionIds.map((c) => c.trim().toLowerCase()).filter(Boolean)),
	];
	if (uniqueConds.length === 0) return new Map();
	const rows = await serviceDb
		.select({
			id: polyMergeJobs.id,
			conditionId: polyMergeJobs.conditionId,
			yesPositionId: polyMergeJobs.yesPositionId,
			noPositionId: polyMergeJobs.noPositionId,
			mergeAmountAtomic: polyMergeJobs.mergeAmountAtomic,
			expectedUsdcAtomic: polyMergeJobs.expectedUsdcAtomic,
			confirmedAt: polyMergeJobs.confirmedAt,
		})
		.from(polyMergeJobs)
		.where(
			and(
				eq(polyMergeJobs.billingAccountId, billingAccountId),
				inArray(polyMergeJobs.conditionId, uniqueConds),
				eq(polyMergeJobs.status, "confirmed"),
				eq(polyMergeJobs.dryRun, false),
				sql`${polyMergeJobs.confirmedAt} IS NOT NULL`,
			),
		)
		.orderBy(asc(polyMergeJobs.confirmedAt), asc(polyMergeJobs.id));

	const byCond = new Map<string, ConfirmedMergeJob[]>();
	for (const row of rows) {
		if (!row.confirmedAt) continue;
		const cond = row.conditionId.toLowerCase();
		const list = byCond.get(cond) ?? [];
		list.push({
			id: row.id,
			yesPositionId: row.yesPositionId,
			noPositionId: row.noPositionId,
			mergeAmountAtomic: row.mergeAmountAtomic,
			expectedUsdcAtomic: row.expectedUsdcAtomic,
			confirmedAtMs: row.confirmedAt.getTime(),
		});
		byCond.set(cond, list);
	}
	return byCond;
}

export async function startMergePipelines(
	deps: StartMergePipelineDeps,
): Promise<Map<string, MergePipelineHandles>> {
	const log = deps.log.child({ subcomponent: "merge-pipeline" });

	if (!deps.environment) {
		log.warn(
			{
				event: "poly.ctf.merge.pipeline_skipped",
				reason: "deploy_environment_missing",
			},
			"merge pipeline: DEPLOY_ENVIRONMENT missing; failing closed with nothing started",
		);
		return new Map();
	}
	const environment = deps.environment;

	const activeConnections = await deps.serviceDb
		.select({ billingAccountId: polyWalletConnections.billingAccountId })
		.from(polyWalletConnections)
		.where(
			and(
				eq(polyWalletConnections.kind, "privy_live"),
				isNull(polyWalletConnections.revokedAt),
			),
		);

	if (activeConnections.length === 0) {
		log.info(
			{ event: "poly.ctf.merge.pipeline_skipped", reason: "no_active_wallet" },
			"merge pipeline: no active privy_live wallets; nothing to start",
		);
		return new Map();
	}

	const clobClient = new PolymarketClobPublicClient();
	const depositMerge = createOfficialDepositWalletMergeFactory({
		polygonRpcUrl: deps.polygonRpcUrl,
	});
	const mergeJobs: MergeJobsPort = new DrizzleMergeJobsAdapter(deps.serviceDb);
	const pipelines = new Map<string, MergePipelineHandles>();
	const scanIntervalMs = deps.scanIntervalMs ?? MERGE_SCAN_INTERVAL_MS;

	const isMarketResolved = async (
		conditionId: `0x${string}`,
	): Promise<boolean | null> => {
		const lowerCid = conditionId.toLowerCase();
		const rows = await deps.serviceDb
			.select({ outcome: polyMarketOutcomes.outcome })
			.from(polyMarketOutcomes)
			.where(
				sql`lower(${polyMarketOutcomes.conditionId}) = ${lowerCid}
					AND (${polyMarketOutcomes.resolvedAt} IS NOT NULL OR ${polyMarketOutcomes.outcome} IN ('winner', 'loser'))`,
			)
			.limit(1);
		if (rows.length > 0) return true;
		const res = await clobClient.getMarketResolution(lowerCid);
		if (res === null) return null;
		return res.closed || res.tokens.some((t) => t.winner === true);
	};

	for (const { billingAccountId } of activeConnections) {
		if (!billingAccountId) continue;
		const tenantLog = log.child({ billing_account_id: billingAccountId });
		let signing: PolyTraderSigningContext | null;
		try {
			signing = await deps.walletPort.resolve(billingAccountId);
		} catch (err) {
			tenantLog.warn(
				{
					event: "poly.ctf.merge.pipeline_skipped",
					reason: "wallet_resolve_failed",
					err: err instanceof Error ? err.message : String(err),
				},
				"merge pipeline: walletPort.resolve threw; skipping tenant",
			);
			continue;
		}
		if (!signing) continue;

		const funderAddress = signing.funderAddress;
		const funderLower = funderAddress.toLowerCase();
		const account = signing.account as unknown as Account;
		const publicClient = createPublicClient({
			chain: polygon,
			pollingInterval: MERGE_POLL_INTERVAL_MS,
			transport: http(deps.polygonRpcUrl),
		});
		const walletClient = createWalletClient({
			account,
			chain: polygon,
			transport: http(deps.polygonRpcUrl),
		}) as WalletClient;

		const usesDepositWallet =
			funderLower !== signing.account.address.toLowerCase();
		const mergePosition = usesDepositWallet
			? (input: MergeDispatchInput) =>
					depositMerge(signing.account, signing.clobCreds, input)
			: undefined;

		const getAccountPolicy = async (): Promise<AccountMergePolicy> => {
			const rows = await deps.serviceDb
				.select({
					mergeMode: polyAccountSettlementControls.mergeMode,
					mergeAllowPmV2: polyAccountSettlementControls.mergeAllowPmV2,
					mergeMinShares: polyAccountSettlementControls.mergeMinShares,
					updatedAt: polyAccountSettlementControls.updatedAt,
				})
				.from(polyAccountSettlementControls)
				.where(
					and(
						eq(polyAccountSettlementControls.billingAccountId, billingAccountId),
						eq(polyAccountSettlementControls.environment, environment),
					),
				)
				.limit(1);
			const row = rows[0];
			if (!row) {
				return {
					mergeMode: DEFAULT_SETTLEMENT_MERGE_MODE,
					allowPmV2: DEFAULT_SETTLEMENT_ALLOW_PM_V2,
					minMergeShares: DEFAULT_SETTLEMENT_MIN_SHARES,
				};
			}
			return {
				mergeMode: row.mergeMode as AccountMergePolicy["mergeMode"],
				allowPmV2: Boolean(row.mergeAllowPmV2),
				minMergeShares: Number(row.mergeMinShares),
				updatedAtMs: row.updatedAt.getTime(),
			};
		};

		const readRecentlySkippedConditions = async (params: {
			readonly conditionIds: readonly string[];
			readonly isDryRun: boolean;
			readonly sinceMs: number;
		}): Promise<Set<string>> => {
			const uniqueConds = [
				...new Set(
					params.conditionIds.map((c) => c.trim().toLowerCase()).filter(Boolean),
				),
			];
			if (uniqueConds.length === 0) return new Set();
			const rows = await deps.serviceDb
				.select({ conditionId: polyMergeJobs.conditionId })
				.from(polyMergeJobs)
				.where(
					and(
						eq(polyMergeJobs.billingAccountId, billingAccountId),
						eq(polyMergeJobs.funderAddress, funderLower),
						inArray(polyMergeJobs.conditionId, uniqueConds),
						eq(polyMergeJobs.status, "skipped"),
						eq(polyMergeJobs.dryRun, params.isDryRun),
						gte(polyMergeJobs.updatedAt, new Date(params.sinceMs)),
					),
				);
			return new Set(rows.map((r) => r.conditionId.toLowerCase()));
		};

		const hasFreshAccountSync = async (): Promise<boolean> => {
			const rows = await deps.serviceDb
				.select({ address: polyWalletBalanceSnapshots.address })
				.from(polyWalletBalanceSnapshots)
				.where(
					and(
						eq(polyWalletBalanceSnapshots.billingAccountId, billingAccountId),
						sql`lower(${polyWalletBalanceSnapshots.address}) = ${funderLower}`,
						eq(polyWalletBalanceSnapshots.status, "ok"),
						sql`${polyWalletBalanceSnapshots.observedAt} >= now() - ${sql.raw(`interval '${BALANCE_FRESHNESS_INTERVAL}'`)}`,
					),
				)
				.limit(1);
			return rows.length > 0;
		};

		const hasOpenPendingFills = async (
			conditionId: `0x${string}`,
		): Promise<boolean> => {
			const lowerCid = conditionId.toLowerCase();
			const rows = await deps.serviceDb
				.select({ cid: polyCopyTradeFills.clientOrderId })
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, billingAccountId),
						eq(polyCopyTradeFills.mode, "live"),
						sql`${normalizedMarketConditionSql()} = ${lowerCid}`,
						unresolvedOrder,
					),
				)
				.limit(1);
			return rows.length > 0;
		};

		const readOpenLiveFills = async () =>
			deps.serviceDb
				.select({
					conditionId: normalizedMarketConditionSql(),
					tokenId: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'token_id'`,
					clientOrderId: polyCopyTradeFills.clientOrderId,
					shares: polyCopyTradeFills.shares,
					lotUsdc: sql<string>`(CASE
						WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
						THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
						ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
					END)`,
					lotAt: sql<string>`(CASE
						WHEN ${polyCopyTradeFills.attributes}->>'last_fill_increase_ms' ~ '^[0-9]{1,15}$'
						THEN (${polyCopyTradeFills.attributes}->>'last_fill_increase_ms')::bigint
						ELSE ceil(extract(epoch from ${polyCopyTradeFills.updatedAt})*1000)::bigint
					END)`,
					createdAt: polyCopyTradeFills.createdAt,
				})
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, billingAccountId),
						eq(polyCopyTradeFills.mode, "live"),
						notPositionTerminal,
						sql`${polyCopyTradeFills.shares} > 0`,
						sql`COALESCE(upper(${polyCopyTradeFills.attributes}->>'side'), 'BUY') <> 'SELL'`,
					),
				);

		const worker = new MergeWorker({
			mergeJobs,
			billingAccountId,
			publicClient,
			walletClient,
			funderAddress,
			account,
			getAccountPolicy,
			...(mergePosition ? { mergePosition } : {}),
			isMarketResolved,
			hasFreshAccountSync,
			hasOpenPendingFills,
			logger: tenantLog,
			finalityBlocks: deps.finalityBlocks ?? 5n,
			tickIntervalMs: deps.tickIntervalMs ?? MERGE_WORKER_DRAIN_INTERVAL_MS,
			reaperIntervalMs: MERGE_POLL_INTERVAL_MS,
		});
		worker.start();

		let scanning = false;
		const runScan = async (): Promise<void> => {
			if (scanning) return;
			scanning = true;
			try {
				await enqueueMatchedPairsForAccount({
					billingAccountId,
					funderAddress,
					getAccountPolicy,
					readOpenLiveFills,
					readConfirmedMerges: (conditionIds) =>
						readConfirmedMergeJobs(
							deps.serviceDb,
							billingAccountId,
							conditionIds,
						),
					readRecentlySkippedConditions,
					getConditionMetadata: (conditionId) =>
						clobClient.getConditionMetadata(conditionId),
					mergeJobs,
					onEnqueued: () => worker.wake(),
					logger: tenantLog,
				});
			} catch (err) {
				tenantLog.error(
					{
						event: "poly.ctf.merge.scan_error",
						err: err instanceof Error ? err.message : String(err),
					},
					"merge scanner: tick failed",
				);
			} finally {
				scanning = false;
			}
		};

		const scanTimer = setInterval(() => {
			void runScan();
		}, scanIntervalMs);
		scanTimer.unref?.();

		pipelines.set(billingAccountId, {
			mergeJobs,
			funderAddress,
			billingAccountId,
			wakeWorker: () => worker.wake(),
			stop: () => {
				clearInterval(scanTimer);
				worker.stop();
			},
		});
	}

	log.info(
		{
			event: "poly.ctf.merge.pipelines_boot_complete",
			environment,
			tenant_count: pipelines.size,
		},
		"merge pipeline: boot complete",
	);
	return pipelines;
}
