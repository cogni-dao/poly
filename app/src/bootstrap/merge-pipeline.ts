// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/merge-pipeline`
 * Purpose: Construct + start the live-only CTF and Protocol V2 (`pm_v2`)
 *   `mergePositions` / `Router.merge` workers when `POLY_CTF_MERGE_MODE` is
 *   `"dry_run"` or `"live"` (task.1791071364). Default `"off"` returns an empty
 *   map with zero DB queries, zero RPC calls, and zero workers.
 * Scope: Multi-tenant live-only (`kind = 'privy_live' AND revoked_at IS NULL`).
 * Invariants:
 *   - DEFAULT_OFF: `mode === "off"` is an immediate no-op.
 *   - LIVE_ONLY: paper wallets never start on-chain merge workers.
 *   - V2_OUTCOME_FROM_CLOB: `pm_v2` resolution checks `poly_market_outcomes`
 *     then CLOB `/markets/{conditionId}` `closed`/`winner`; never calls
 *     `NegRiskModule.getResult`.
 *   - FAIL_CLOSED_SYNC_GUARDS: PR 1 omits `hasFreshAccountSync` /
 *     `hasOpenPendingFills` so `MergeWorker` refuses to broadcast until the
 *     enqueuer wires live sync freshness + pending-fill guards and the pre-live
 *     gate checklist clears.
 * Side-effects: IO (DB read at boot, Polygon RPC reads/writes when non-off).
 * Links: work/items/task.1791071364, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption
 * @public
 */

import { polyWalletConnections } from "@cogni/poly-db-schema";
import { PolymarketClobPublicClient } from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	PolyTraderSigningContext,
	PolyTraderWalletPort,
} from "@cogni/poly-wallet";
import { and, eq, isNull, sql } from "drizzle-orm";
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
import type { MergePipelineMode } from "@/core";
import { type MergeDispatchInput, MergeWorker } from "@/features/merge";
import type { MergeJobsPort } from "@/ports";
import { polyMarketOutcomes } from "@/shared/db";
import { createOfficialDepositWalletMergeFactory } from "./poly-trader-wallet";

const MERGE_POLL_INTERVAL_MS = 10 * 60 * 1000;
const MERGE_WORKER_DRAIN_INTERVAL_MS = 15_000;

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
	readonly mode: MergePipelineMode;
	readonly allowPmV2: boolean;
	readonly log: Logger;
	readonly finalityBlocks?: bigint;
	readonly tickIntervalMs?: number;
}

export async function startMergePipelines(
	deps: StartMergePipelineDeps,
): Promise<Map<string, MergePipelineHandles>> {
	const log = deps.log.child({ subcomponent: "merge-pipeline" });

	if (deps.mode === "off") {
		log.info(
			{ event: "poly.ctf.merge.pipeline_skipped", reason: "mode_off" },
			"merge pipeline: POLY_CTF_MERGE_MODE=off; nothing started",
		);
		return new Map();
	}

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
			funderAddress.toLowerCase() !== signing.account.address.toLowerCase();
		const mergePosition = usesDepositWallet
			? (input: MergeDispatchInput) =>
					depositMerge(signing.account, signing.clobCreds, input)
			: undefined;

		const worker = new MergeWorker({
			mergeJobs,
			billingAccountId,
			publicClient,
			walletClient,
			funderAddress,
			account,
			mode: deps.mode,
			allowPmV2: deps.allowPmV2,
			...(mergePosition ? { mergePosition } : {}),
			isMarketResolved,
			logger: tenantLog,
			finalityBlocks: deps.finalityBlocks ?? 5n,
			tickIntervalMs: deps.tickIntervalMs ?? MERGE_WORKER_DRAIN_INTERVAL_MS,
			reaperIntervalMs: MERGE_POLL_INTERVAL_MS,
		});
		worker.start();

		pipelines.set(billingAccountId, {
			mergeJobs,
			funderAddress,
			billingAccountId,
			wakeWorker: () => worker.wake(),
			stop: () => worker.stop(),
		});
	}

	log.info(
		{
			event: "poly.ctf.merge.pipelines_boot_complete",
			mode: deps.mode,
			allow_pm_v2: deps.allowPmV2,
			tenant_count: pipelines.size,
		},
		"merge pipeline: boot complete",
	);
	return pipelines;
}
