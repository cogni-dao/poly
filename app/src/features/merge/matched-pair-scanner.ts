// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `features/merge/matched-pair-scanner`
 * Purpose: Per-account 60s matched YES+NO pair scanner that enqueues idempotent
 *   `poly_merge_jobs` rows from confirmed live fills minus confirmed non-dry-run
 *   merge jobs (`merge-lot-reduction.ts`, task.1791071379).
 * Scope: Live-only. Immediate no-op with zero fill queries and zero RPC/API
 *   calls when `mergeMode === "off"`. Never guesses `ctf` `neg_risk`.
 * Invariants:
 *   - OFF_MEANS_ZERO_IO: returns immediately when `getAccountPolicy()` reports
 *     `mergeMode === "off"`.
 *   - FIFO_SUBTRACTION: applies confirmed `dry_run = false AND status = 'confirmed'`
 *     merge jobs via `applyConfirmedMergesFifo` before sizing matched pairs.
 *   - NEVER_GUESS_NEG_RISK: `ctf` markets call `getConditionMetadata`; failures
 *     and closed markets skip cleanly for the next scan.
 *   - PM_V2_ZERO_METADATA_CALL: `pm_v2` derives flavor (`pm-v2-router`) and
 *     collateral (`pUSD`) from `ledgerFromPositionId` with zero metadata fetches.
 * Side-effects: IO via injected callbacks only.
 * Links: work/items/task.1791071379, https://poly.cognidao.org/knowledge/algorithm-account-lifecycle
 * @public
 */

import {
	type ClobConditionMetadataResult,
	ledgerFromPositionId,
	POLYGON_PUSD,
	POLYGON_USDC_E,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	MERGE_CENT_STEP_ATOMIC,
	MERGE_DEFAULT_SAFETY_BUFFER_ATOMIC,
} from "@cogni/poly-market-provider/policy";
import {
	applyConfirmedMergesFifo,
	type ConfirmedMergeJob,
	type TimedMergeableLot,
} from "@/features/trading/merge-lot-reduction";
import type { MergeJobsPort } from "@/ports";
import type { AccountMergePolicy } from "./merge-worker";

/** Cooldown before re-enqueueing a condition that terminated as `skipped` (prevents 60s permanent row churn). */
export const MERGE_SKIP_COOLDOWN_MS = 15 * 60_000;

const CONDITION_ID_HEX_RE = /^0x[a-f0-9]{64}$/;
const BYTES31_RIGHT_PADDED_RE = /^0x[a-f0-9]{62}00$/;
const LOT_DUST_EPS = 1e-9;

export interface OpenLiveFillLotRow {
	readonly conditionId: string;
	readonly tokenId: string | null;
	readonly clientOrderId: string;
	readonly shares: string | number | null;
	readonly lotUsdc: string | number;
	readonly lotAt: string | number;
	readonly createdAt: Date;
}

interface LoggerLike {
	info: (obj: object, msg?: string) => void;
	warn: (obj: object, msg?: string) => void;
}

export interface ReadRecentlySkippedParams {
	readonly conditionIds: readonly string[];
	readonly isDryRun: boolean;
	readonly sinceMs: number;
}

export interface EnqueueMatchedPairsDeps {
	readonly billingAccountId: string;
	readonly funderAddress: `0x${string}`;
	readonly getAccountPolicy: () => Promise<AccountMergePolicy>;
	readonly readOpenLiveFills: () => Promise<readonly OpenLiveFillLotRow[]>;
	readonly readConfirmedMerges: (
		conditionIds: readonly string[],
	) => Promise<ReadonlyMap<string, readonly ConfirmedMergeJob[]>>;
	readonly readRecentlySkippedConditions?: (
		params: ReadRecentlySkippedParams,
	) => Promise<ReadonlySet<string>>;
	readonly getConditionMetadata: (
		conditionId: string,
	) => Promise<ClobConditionMetadataResult>;
	readonly mergeJobs: Pick<MergeJobsPort, "enqueue">;
	readonly nowMs?: () => number;
	readonly onEnqueued?: () => void;
	readonly logger: LoggerLike;
}

export interface EnqueueMatchedPairsResult {
	readonly mode: AccountMergePolicy["mergeMode"];
	readonly scannedConditions: number;
	readonly enqueued: number;
	readonly alreadyActive: number;
	readonly skipped: number;
}

function compareLotOrder(a: TimedMergeableLot, b: TimedMergeableLot): number {
	return (
		a.atMs - b.atMs ||
		(a.clientOrderId < b.clientOrderId
			? -1
			: a.clientOrderId > b.clientOrderId
				? 1
				: 0)
	);
}

function sumRemainingShares(lots: readonly TimedMergeableLot[]): number {
	let total = 0;
	for (const lot of lots) {
		if (Number.isFinite(lot.shares) && lot.shares > 0) total += lot.shares;
	}
	return total;
}

function floorToCentAtomic(shares: number): bigint {
	if (!(shares > 0) || !Number.isFinite(shares)) return 0n;
	const atomic = BigInt(Math.floor(shares * 1_000_000));
	if (atomic <= 0n) return 0n;
	return (atomic / MERGE_CENT_STEP_ATOMIC) * MERGE_CENT_STEP_ATOMIC;
}

function orderPmV2Pair(tokA: string, tokB: string): [string, string] {
	const outA = BigInt(tokA) & 0xffn;
	const outB = BigInt(tokB) & 0xffn;
	return outA <= outB ? [tokA, tokB] : [tokB, tokA];
}

export async function enqueueMatchedPairsForAccount(
	deps: EnqueueMatchedPairsDeps,
): Promise<EnqueueMatchedPairsResult> {
	let policy: AccountMergePolicy;
	try {
		policy = await deps.getAccountPolicy();
	} catch (err) {
		deps.logger.warn(
			{
				event: "poly.ctf.merge.scan_policy_read_failed",
				err: err instanceof Error ? err.message : String(err),
			},
			"merge scanner: failed to read account settlement policy; skipping scan",
		);
		return {
			mode: "off",
			scannedConditions: 0,
			enqueued: 0,
			alreadyActive: 0,
			skipped: 0,
		};
	}

	if (policy.mergeMode === "off") {
		return {
			mode: "off",
			scannedConditions: 0,
			enqueued: 0,
			alreadyActive: 0,
			skipped: 0,
		};
	}

	const fillRows = await deps.readOpenLiveFills();
	const lotsByCondAndToken = new Map<
		string,
		Map<string, TimedMergeableLot[]>
	>();

	for (const row of fillRows) {
		const cond = row.conditionId.trim().toLowerCase();
		if (!CONDITION_ID_HEX_RE.test(cond)) continue;
		const tokenId = row.tokenId?.trim();
		if (!tokenId) continue;
		const shares = Number(row.shares ?? 0);
		if (!(shares > LOT_DUST_EPS) || !Number.isFinite(shares)) continue;
		const costUsdc = Number(row.lotUsdc);
		const atMsRaw = Number(row.lotAt);
		const createdAtMs = row.createdAt.getTime();
		const byToken =
			lotsByCondAndToken.get(cond) ?? new Map<string, TimedMergeableLot[]>();
		const lots = byToken.get(tokenId) ?? [];
		lots.push({
			shares,
			costUsdc: Number.isFinite(costUsdc) ? costUsdc : 0,
			atMs: Number.isFinite(atMsRaw) ? atMsRaw : createdAtMs,
			clientOrderId: row.clientOrderId,
			createdAtMs,
		});
		byToken.set(tokenId, lots);
		lotsByCondAndToken.set(cond, byToken);
	}

	const candidateConds: string[] = [];
	for (const [cond, byToken] of lotsByCondAndToken) {
		if (byToken.size >= 2) candidateConds.push(cond);
	}
	if (candidateConds.length === 0) {
		return {
			mode: policy.mergeMode,
			scannedConditions: 0,
			enqueued: 0,
			alreadyActive: 0,
			skipped: 0,
		};
	}

	const isDryRun = policy.mergeMode !== "live";
	const nowMs = (deps.nowMs ?? Date.now)();
	const cooldownFloorMs = nowMs - MERGE_SKIP_COOLDOWN_MS;
	const sinceMs =
		policy.updatedAtMs !== undefined && Number.isFinite(policy.updatedAtMs)
			? Math.max(cooldownFloorMs, policy.updatedAtMs)
			: cooldownFloorMs;

	const [confirmedByCond, recentlySkipped] = await Promise.all([
		deps.readConfirmedMerges(candidateConds),
		deps.readRecentlySkippedConditions
			? deps.readRecentlySkippedConditions({
					conditionIds: candidateConds,
					isDryRun,
					sinceMs,
				})
			: Promise.resolve(new Set<string>()),
	]);
	const minMergeSharesAtomic =
		BigInt(Math.max(1, Math.floor(policy.minMergeShares))) * 1_000_000n;
	const funderLower = deps.funderAddress.toLowerCase() as `0x${string}`;
	let enqueued = 0;
	let alreadyActive = 0;
	let skipped = 0;

	for (const cond of candidateConds) {
		if (recentlySkipped.has(cond)) {
			skipped += 1;
			continue;
		}
		const byToken = lotsByCondAndToken.get(cond);
		if (!byToken) continue;
		let minOpenLotCreatedAtMs = Number.POSITIVE_INFINITY;
		for (const lots of byToken.values()) {
			lots.sort(compareLotOrder);
			for (const lot of lots) {
				if (lot.createdAtMs < minOpenLotCreatedAtMs) {
					minOpenLotCreatedAtMs = lot.createdAtMs;
				}
			}
		}

		// Parity with order-ledger.ts: confirmed merges from an earlier closed
		// lifecycle must never subtract from newly opened lots on the same condition.
		const jobs = (confirmedByCond.get(cond) ?? []).filter(
			(j) => j.confirmedAtMs >= minOpenLotCreatedAtMs,
		);
		const reduced =
			jobs.length > 0
				? applyConfirmedMergesFifo({ lotsByToken: byToken, jobs })
				: { remainingByToken: byToken };

		const activeTokens: Array<{ tokenId: string; shares: number }> = [];
		for (const [tokenId, lots] of reduced.remainingByToken) {
			const remainingShares = sumRemainingShares(lots);
			if (remainingShares > LOT_DUST_EPS) {
				activeTokens.push({ tokenId, shares: remainingShares });
			}
		}

		// Binary YES+NO pair merges only.
		if (activeTokens.length !== 2) {
			skipped += 1;
			continue;
		}
		const [t0, t1] = activeTokens;
		if (!t0 || !t1) {
			skipped += 1;
			continue;
		}

		const matchedShares = Math.min(t0.shares, t1.shares);
		// Align minimum check with decideMerge's 0.10-share safety buffer and cent-floor
		// so pairs in [min, min + 0.10) do not churn into below_min_merge_shares skips.
		const matchedAtomic = BigInt(Math.floor(matchedShares * 1_000_000));
		const afterBufferAtomic =
			matchedAtomic > MERGE_DEFAULT_SAFETY_BUFFER_ATOMIC
				? matchedAtomic - MERGE_DEFAULT_SAFETY_BUFFER_ATOMIC
				: 0n;
		const mergeableAfterBuffer =
			(afterBufferAtomic / MERGE_CENT_STEP_ATOMIC) * MERGE_CENT_STEP_ATOMIC;
		if (mergeableAfterBuffer < minMergeSharesAtomic) {
			skipped += 1;
			continue;
		}

		const ledger0 = ledgerFromPositionId(t0.tokenId);
		const ledger1 = ledgerFromPositionId(t1.tokenId);
		if (ledger0 === null || ledger1 === null || ledger0 !== ledger1) {
			skipped += 1;
			continue;
		}
		const protocol = ledger0;
		if (protocol === "pm_v2" && !policy.allowPmV2) {
			skipped += 1;
			continue;
		}

		const amountAtomic = floorToCentAtomic(matchedShares);
		if (amountAtomic <= 0n) {
			skipped += 1;
			continue;
		}

		let yesPositionId: string;
		let noPositionId: string;
		let flavor: "ctf-standard" | "ctf-neg-risk" | "pm-v2-router";
		let collateralToken: `0x${string}`;

		if (protocol === "pm_v2") {
			if (!BYTES31_RIGHT_PADDED_RE.test(cond)) {
				skipped += 1;
				continue;
			}
			// Fail-fast parity with observePmV2MergeBurn (Ids.sol:computePositionId).
			const cidPrefix = BigInt(cond) >> 8n;
			if (
				BigInt(t0.tokenId) >> 8n !== cidPrefix ||
				BigInt(t1.tokenId) >> 8n !== cidPrefix
			) {
				skipped += 1;
				continue;
			}
			[yesPositionId, noPositionId] = orderPmV2Pair(t0.tokenId, t1.tokenId);
			flavor = "pm-v2-router";
			collateralToken = POLYGON_PUSD.toLowerCase() as `0x${string}`;
		} else {
			const meta = await deps.getConditionMetadata(cond);
			if (!meta.ok) {
				deps.logger.warn(
					{
						event: "poly.ctf.merge.scan_metadata_unavailable",
						condition_id: cond,
						reason: meta.reason,
					},
					"merge scanner: CLOB condition metadata unavailable; skipping CTF condition",
				);
				skipped += 1;
				continue;
			}
			if (meta.value.closed) {
				skipped += 1;
				continue;
			}
			flavor = meta.value.negRisk ? "ctf-neg-risk" : "ctf-standard";
			collateralToken = POLYGON_USDC_E.toLowerCase() as `0x${string}`;
			const firstMetaToken = meta.value.tokens[0]?.tokenId;
			const secondMetaToken = meta.value.tokens[1]?.tokenId;
			if (firstMetaToken === t1.tokenId && secondMetaToken === t0.tokenId) {
				yesPositionId = t1.tokenId;
				noPositionId = t0.tokenId;
			} else {
				yesPositionId = t0.tokenId;
				noPositionId = t1.tokenId;
			}
		}

		const result = await deps.mergeJobs.enqueue({
			billingAccountId: deps.billingAccountId,
			funderAddress: funderLower,
			conditionId: cond as `0x${string}`,
			yesPositionId,
			noPositionId,
			protocol,
			flavor,
			collateralToken,
			mergeAmountAtomic: amountAtomic.toString(),
			expectedUsdcAtomic: amountAtomic.toString(),
			dryRun: isDryRun,
		});

		if (result.alreadyActive) {
			alreadyActive += 1;
		} else if (result.jobId !== null) {
			enqueued += 1;
		} else {
			skipped += 1;
		}
	}

	if (enqueued > 0) {
		deps.onEnqueued?.();
		deps.logger.info(
			{
				event: "poly.ctf.merge.scan_enqueued",
				mode: policy.mergeMode,
				scanned_conditions: candidateConds.length,
				enqueued,
				already_active: alreadyActive,
				skipped,
			},
			"merge scanner: enqueued matched-pair merge jobs",
		);
	}

	return {
		mode: policy.mergeMode,
		scannedConditions: candidateConds.length,
		enqueued,
		alreadyActive,
		skipped,
	};
}
