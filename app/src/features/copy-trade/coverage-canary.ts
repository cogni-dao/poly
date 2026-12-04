// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/coverage-canary`
 * Purpose: Hourly mirror coverage canary (task.1791071017). For one closed hour H and every active (tenant, target) pair, compare the target's Data API TRADE transaction hashes with that tenant's mirror decisions, and report the share of target trades that never produced a decision. bug.5079 ran about 15 hours unseen; this is the hourly number story.5033's Done-when needs.
 * Scope: Pure orchestration over injected ports (assignments, Data API trade walk, decision reads, receipt reads, logger, metrics sink). Owns no I/O, no timer, no SQL. The job file wires ports and cadence; `coverage-canary-reads.ts` owns the SQL.
 * Invariants:
 *   - JOIN_KEY_IS_TENANT_TARGET — one result per (billing account, target wallet).
 *   - HOUR_CLOSES_AFTER_LAG — hour H = [start, start+1h) is read only once `now >= start+1h+15m`, so late decisions land before the hour is judged (`closableHourStartMs`).
 *   - DENOMINATOR_IS_DATA_API_TRADES — distinct lowercase `transactionHash` of the target's `/v2/activity` TRADE rows in H. A tx that predates the tenant's `mirror_activated_at` is not owed a decision and is excluded (`excluded_pre_activation`).
 *   - DECISION_IS_PER_FAMILY — fill-driven tenants (every kind except `position_gap`): a decision row whose `fill_id` is `chain:<tx>:...` for that tx. A skip row counts, including `protocol_v2_placement_disabled`. `position_gap` tenants: a completed or skipped reconcile run whose target snapshot is as-of at or after the trade. A run reconciles the whole target book from one snapshot, so the evidence is run-level, not token-level (see the task deviation note).
 *   - UNKNOWN_IS_UNAVAILABLE_NOT_ZERO — a truncated walk, a failed read or a rate limit yields `status:"unavailable"` with a reason; the ratio and gauge are then withheld, never reported as 0 or 1.
 *   - ONE_WALK_PER_TARGET — one paginated `/v2/activity` walk per target wallet per hour, shared by every tenant that mirrors it, at most `COVERAGE_MAX_ACTIVITY_PAGES` pages, single-flight and paced through the shared Data API limiter (the caller's port owns the limiter).
 *   - RECEIPT_READS_ARE_CAPPED — at most `COVERAGE_MAX_RECEIPT_READS_PER_TARGET` receipt reads per target per hour, only for undecided txs, earliest first. The `OrderFilled` emitters found are compared with the injected exchange list; an emitter outside it logs `unknown_exchange`.
 *   - IDEMPOTENT_HOUR — both SQL reads end at hour end + `COVERAGE_CLOSE_LAG_MS`, never at `now()`, so the result is a pure function of (hour, Data API rows, decision rows); a new leader repeating an hour emits the same numbers under the same `hour_start`.
 *   - GAUGES_NEVER_STALE — every unavailable, empty or withheld path removes the labelled series; `unknown_exchange` is published only when receipts ran, read at least one, none failed, and the cap covered every undecided tx.
 *   - EMITTER_ATTRIBUTION — each `hour_closed` line carries `undecided_by_emitter` (known and unknown emitters, one count per tx per distinct emitter) and `trades_total = trades + excluded_pre_activation`.
 * Side-effects: none directly; calls injected ports and logger.
 * Links: https://poly.cognidao.org/work/items/task.1791071017, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption, work/items/bug.5074, work/items/bug.5079
 * @public
 */

import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

export const COVERAGE_HOUR_MS = 3_600_000;
/** An hour is judged this long after it ends. */
export const COVERAGE_CLOSE_LAG_MS = 900_000;
export const COVERAGE_ACTIVITY_PAGE_LIMIT = 1000;
export const COVERAGE_MAX_ACTIVITY_PAGES = 10;
export const COVERAGE_MAX_RECEIPT_READS_PER_TARGET = 20;
/** Decision-tx read ceiling per (tenant, target, hour); one more row proves truncation. */
export const COVERAGE_MAX_DECISION_TXS = 10_000;
export const COVERAGE_MISSING_SAMPLE = 5;

export type CoveragePolicyFamily = "fill_driven" | "position_gap";

export interface CoverageAssignment {
	billingAccountId: string;
	/** Lowercase 0x wallet. */
	targetWallet: string;
	policy: CoveragePolicyFamily;
	/** `mirror_activated_at`; trades before it are not owed a decision. */
	activatedAtMs: number;
}

export interface CoverageTrade {
	/** Lowercase transaction hash. */
	txHash: string;
	timestampMs: number;
}

export interface CoverageTradeWalk {
	/** False when the page budget ran out or a cursor repeated: the trade list is partial. */
	complete: boolean;
	trades: readonly CoverageTrade[];
	pages: number;
}

export interface CoverageLogger {
	info(obj: Record<string, unknown>, msg: string): void;
	warn(obj: Record<string, unknown>, msg: string): void;
}

export interface CoverageMetricsSink {
	setCoverageRatio(
		labels: { tenant: string; target: string; policy: CoveragePolicyFamily },
		ratio: number,
	): void;
	/** Remove the series: an unavailable or empty hour must not leave last hour's value. */
	clearCoverageRatio(labels: {
		tenant: string;
		target: string;
		policy: CoveragePolicyFamily;
	}): void;
	setUnknownExchange(labels: { target: string }, count: number): void;
	clearUnknownExchange(labels: { target: string }): void;
	/** Start (unix seconds) of the latest hour the job finished; a dead job shows as a growing age. */
	setLastHourStartSeconds(seconds: number): void;
	/** Remove the last-hour series (job stopped): a demoted pod must not report a stale hour. */
	clearLastHourStartSeconds(): void;
}

export interface CoveragePorts {
	/** Active (tenant, target) assignments, e.g. `targetSource.listAllActive()`. */
	listAssignments(signal: AbortSignal): Promise<readonly CoverageAssignment[]>;
	/** One paginated walk of the target's TRADE rows in [startSec, endSec] (inclusive). */
	walkTargetTrades(args: {
		wallet: string;
		startSec: number;
		endSec: number;
		signal: AbortSignal;
	}): Promise<CoverageTradeWalk>;
	/** Lowercase tx hashes of `chain:<tx>:...` decisions in [sinceMs, untilMs). */
	readDecisionTxs(args: {
		billingAccountId: string;
		targetWallet: string;
		sinceMs: number;
		untilMs: number;
		signal: AbortSignal;
	}): Promise<{ txHashes: ReadonlySet<string>; truncated: boolean }>;
	/** Latest target-snapshot as-of (ms) of a completed or skipped run started in [sinceMs, untilMs), or null. */
	readLatestReconcileAsOfMs(args: {
		billingAccountId: string;
		targetWallet: string;
		sinceMs: number;
		untilMs: number;
		signal: AbortSignal;
	}): Promise<number | null>;
	/**
	 * Addresses that emitted `OrderFilled` in the tx receipt (lowercase), or null
	 * when the receipt could not be read. Absent port = receipts disabled.
	 */
	readOrderFilledEmitters?(
		txHash: string,
		signal: AbortSignal,
	): Promise<readonly string[] | null>;
	/** Protocol-registry `OrderFilled` emitters (task.1791071013), compared lowercase; an emitter outside it is `unknown_exchange`. */
	knownExchanges: readonly string[];
	logger: CoverageLogger;
	metrics?: CoverageMetricsSink | undefined;
}

export type CoverageUnavailableReason =
	| "rate_limited"
	| "data_api_error"
	| "walk_incomplete"
	| "decision_read_failed"
	| "decision_read_truncated";

export interface CoverageHourOutcome {
	hourStartMs: number;
	/** Wallets whose walk finished (ok or no trades). A tenant read failure does not retry the wallet. */
	completedWallets: readonly string[];
	/** Wallets whose walk did not finish; safe to retry. */
	failedWallets: ReadonlyArray<{
		wallet: string;
		reason: CoverageUnavailableReason;
	}>;
	tenantsOk: number;
	tenantsUnavailable: number;
}

/** Start (ms) of the latest hour that is closed at `nowMs`: its end plus the lag has passed. */
export function closableHourStartMs(nowMs: number): number {
	return (
		Math.floor((nowMs - COVERAGE_CLOSE_LAG_MS) / COVERAGE_HOUR_MS) *
			COVERAGE_HOUR_MS -
		COVERAGE_HOUR_MS
	);
}

export interface ActivityPageRow {
	transactionHash: string;
	/** Unix seconds. */
	timestamp: number;
}

/**
 * Walk cursor pages until the feed ends or `maxPages` is spent. An exhausted
 * budget returns `complete:false`, never a silent short list. Trades are
 * deduplicated by lowercase tx hash, keeping the earliest timestamp.
 */
export async function walkTradePages(args: {
	listPage: (
		cursor: string | undefined,
	) => Promise<{ rows: readonly ActivityPageRow[]; nextCursor: string | null }>;
	maxPages?: number;
	/** Pause between pages so the canary stays polite behind trading reads. */
	pageDelayMs?: number;
	sleep?: (ms: number) => Promise<void>;
	signal?: AbortSignal;
}): Promise<CoverageTradeWalk> {
	const maxPages = args.maxPages ?? COVERAGE_MAX_ACTIVITY_PAGES;
	const delay = args.pageDelayMs ?? 0;
	const sleep =
		args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const byTx = new Map<string, number>();
	const cursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 1; page <= maxPages; page += 1) {
		args.signal?.throwIfAborted();
		const result = await args.listPage(cursor);
		for (const row of result.rows) {
			const tx = row.transactionHash.toLowerCase();
			const ms = row.timestamp * 1000;
			const prior = byTx.get(tx);
			if (prior === undefined || ms < prior) byTx.set(tx, ms);
		}
		const trades = [...byTx].map(([txHash, timestampMs]) => ({
			txHash,
			timestampMs,
		}));
		if (result.nextCursor === null)
			return { complete: true, trades, pages: page };
		if (cursors.has(result.nextCursor)) {
			// A repeating cursor would loop forever; treat the feed as unread.
			return { complete: false, trades, pages: page };
		}
		cursors.add(result.nextCursor);
		cursor = result.nextCursor;
		if (page === maxPages) return { complete: false, trades, pages: page };
		if (delay > 0) await sleep(delay);
	}
	return { complete: false, trades: [], pages: 0 };
}

export interface TenantCoverageEvaluation {
	eligible: number;
	excludedPreActivation: number;
	covered: number;
	missing: readonly CoverageTrade[];
}

/** Pure: which of the hour's trades have a decision for this tenant. */
export function evaluateTenantCoverage(input: {
	trades: readonly CoverageTrade[];
	policy: CoveragePolicyFamily;
	activatedAtMs: number;
	decisionTxs: ReadonlySet<string>;
	latestReconcileAsOfMs: number | null;
}): TenantCoverageEvaluation {
	const missing: CoverageTrade[] = [];
	let eligible = 0;
	let excluded = 0;
	let covered = 0;
	for (const trade of input.trades) {
		if (trade.timestampMs < input.activatedAtMs) {
			excluded += 1;
			continue;
		}
		eligible += 1;
		const decided =
			input.policy === "position_gap"
				? input.latestReconcileAsOfMs !== null &&
					input.latestReconcileAsOfMs >= trade.timestampMs
				: input.decisionTxs.has(trade.txHash);
		if (decided) covered += 1;
		else missing.push(trade);
	}
	return {
		eligible,
		excludedPreActivation: excluded,
		covered,
		missing,
	};
}

const errorReason = (err: unknown): CoverageUnavailableReason => {
	const status = (err as { status?: unknown } | null)?.status;
	return status === 429 ? "rate_limited" : "data_api_error";
};

const tenantLabel = (billingAccountId: string): string =>
	billingAccountId.slice(0, 8);

/**
 * Judge one closed hour. Sequential across targets (single-flight against the
 * shared Data API limiter). `only` limits the pass to wallets that earlier
 * attempts did not finish, so a retry never repeats finished work. Both SQL
 * reads end at hour end + the close lag, so the result is a pure function of
 * (hour, Data API rows, decision rows).
 */
export async function runCoverageHour(
	ports: CoveragePorts,
	hourStartMs: number,
	opts: { signal: AbortSignal; only?: (wallet: string) => boolean },
): Promise<CoverageHourOutcome> {
	const { signal } = opts;
	const logger = ports.logger;
	const hourEndMs = hourStartMs + COVERAGE_HOUR_MS;
	const untilMs = hourEndMs + COVERAGE_CLOSE_LAG_MS;
	const hourStart = new Date(hourStartMs).toISOString();
	const known = new Set(ports.knownExchanges.map((a) => a.toLowerCase()));

	const assignments = await ports.listAssignments(signal);
	const byWallet = new Map<string, CoverageAssignment[]>();
	for (const a of assignments) {
		const wallet = a.targetWallet.toLowerCase();
		if (opts.only && !opts.only(wallet)) continue;
		const list = byWallet.get(wallet) ?? [];
		list.push({ ...a, targetWallet: wallet });
		byWallet.set(wallet, list);
	}

	const outcome = {
		hourStartMs,
		completedWallets: [] as string[],
		failedWallets: [] as Array<{
			wallet: string;
			reason: CoverageUnavailableReason;
		}>,
		tenantsOk: 0,
		tenantsUnavailable: 0,
	};

	const clearTenant = (tenant: CoverageAssignment): void =>
		ports.metrics?.clearCoverageRatio({
			tenant: tenantLabel(tenant.billingAccountId),
			target: tenant.targetWallet,
			policy: tenant.policy,
		});

	for (const [wallet, tenants] of byWallet) {
		signal.throwIfAborted();
		const clearWallet = (): void => {
			for (const tenant of tenants) clearTenant(tenant);
			ports.metrics?.clearUnknownExchange({ target: wallet });
		};
		let walk: CoverageTradeWalk;
		try {
			walk = await ports.walkTargetTrades({
				wallet,
				startSec: Math.floor(hourStartMs / 1000),
				endSec: Math.floor(hourEndMs / 1000) - 1,
				signal,
			});
		} catch (err) {
			signal.throwIfAborted();
			const reason = errorReason(err);
			outcome.failedWallets.push({ wallet, reason });
			clearWallet();
			logger.warn(
				{
					event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
					phase: "target_unavailable",
					hour_start: hourStart,
					target_wallet: wallet,
					reason,
					...safeErrorDimensions(err),
				},
				"mirror coverage canary could not read the target's trades; will retry",
			);
			continue;
		}
		if (!walk.complete) {
			outcome.failedWallets.push({ wallet, reason: "walk_incomplete" });
			clearWallet();
			logger.warn(
				{
					event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
					phase: "target_unavailable",
					hour_start: hourStart,
					target_wallet: wallet,
					reason: "walk_incomplete",
					pages: walk.pages,
					trades_seen: walk.trades.length,
				},
				"mirror coverage canary walk hit its page budget; ratio withheld",
			);
			continue;
		}
		outcome.completedWallets.push(wallet);

		type Evaluated =
			| {
					tenant: CoverageAssignment;
					status: "ok";
					evaluation: TenantCoverageEvaluation;
			  }
			| {
					tenant: CoverageAssignment;
					status: "unavailable";
					reason: CoverageUnavailableReason;
					errorDims?: Record<string, unknown>;
			  };
		const evaluated: Evaluated[] = [];
		for (const tenant of tenants) {
			signal.throwIfAborted();
			try {
				let decisionTxs: ReadonlySet<string> = new Set();
				let latestReconcileAsOfMs: number | null = null;
				if (tenant.policy === "position_gap") {
					latestReconcileAsOfMs = await ports.readLatestReconcileAsOfMs({
						billingAccountId: tenant.billingAccountId,
						targetWallet: wallet,
						sinceMs: hourStartMs,
						untilMs,
						signal,
					});
				} else {
					const read = await ports.readDecisionTxs({
						billingAccountId: tenant.billingAccountId,
						targetWallet: wallet,
						sinceMs: hourStartMs,
						untilMs,
						signal,
					});
					if (read.truncated) {
						evaluated.push({
							tenant,
							status: "unavailable",
							reason: "decision_read_truncated",
						});
						continue;
					}
					decisionTxs = read.txHashes;
				}
				evaluated.push({
					tenant,
					status: "ok",
					evaluation: evaluateTenantCoverage({
						trades: walk.trades,
						policy: tenant.policy,
						activatedAtMs: tenant.activatedAtMs,
						decisionTxs,
						latestReconcileAsOfMs,
					}),
				});
			} catch (err) {
				signal.throwIfAborted();
				evaluated.push({
					tenant,
					status: "unavailable",
					reason: "decision_read_failed",
					errorDims: safeErrorDimensions(err),
				});
			}
		}

		// Receipts: undecided txs only (union over tenants), earliest first, capped.
		const undecided = new Map<string, number>();
		for (const e of evaluated) {
			if (e.status !== "ok") continue;
			for (const trade of e.evaluation.missing) {
				undecided.set(trade.txHash, trade.timestampMs);
			}
		}
		const toRead = [...undecided]
			.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
			.slice(0, COVERAGE_MAX_RECEIPT_READS_PER_TARGET)
			.map(([tx]) => tx);
		const receiptsTruncated = undecided.size > toRead.length;
		const emittersByTx = new Map<string, readonly string[]>();
		let receiptsRead = 0;
		let receiptsFailed = 0;
		let receiptsNoOrderFilled = 0;
		let unknownExchange = 0;
		if (ports.readOrderFilledEmitters) {
			for (const tx of toRead) {
				signal.throwIfAborted();
				let emitters: readonly string[] | null = null;
				try {
					emitters = await ports.readOrderFilledEmitters(tx, signal);
				} catch {
					emitters = null;
				}
				if (emitters === null) {
					receiptsFailed += 1;
					continue;
				}
				receiptsRead += 1;
				const distinct = [...new Set(emitters.map((a) => a.toLowerCase()))];
				emittersByTx.set(tx, distinct);
				if (distinct.length === 0) {
					receiptsNoOrderFilled += 1;
					continue;
				}
				const unknown = distinct.filter((a) => !known.has(a));
				if (unknown.length > 0) {
					unknownExchange += 1;
					logger.warn(
						{
							event: EVENT_NAMES.POLY_MIRROR_COVERAGE_UNKNOWN_EXCHANGE,
							hour_start: hourStart,
							target_wallet: wallet,
							tx_hash: tx,
							emitters: unknown,
						},
						"undecided target trade emitted OrderFilled from an address outside the exchange registry",
					);
				}
			}
		}
		// A stopped job must not publish: the caller aborts the signal on stop.
		signal.throwIfAborted();
		// A count is only honest when receipts ran, every undecided tx was read
		// (none truncated by the cap, none failed); otherwise withhold it rather
		// than publish a partial.
		if (
			ports.readOrderFilledEmitters &&
			receiptsRead > 0 &&
			receiptsFailed === 0 &&
			!receiptsTruncated
		) {
			ports.metrics?.setUnknownExchange({ target: wallet }, unknownExchange);
		} else {
			ports.metrics?.clearUnknownExchange({ target: wallet });
		}

		for (const e of evaluated) {
			const base = {
				event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
				hour_start: hourStart,
				billing_account_id: e.tenant.billingAccountId,
				target_wallet: wallet,
				policy: e.tenant.policy,
			};
			if (e.status === "unavailable") {
				outcome.tenantsUnavailable += 1;
				clearTenant(e.tenant);
				logger.warn(
					{
						...base,
						phase: "tenant_unavailable",
						reason: e.reason,
						...(e.errorDims ?? {}),
					},
					"mirror coverage canary could not read this tenant's decisions; ratio withheld",
				);
				continue;
			}
			outcome.tenantsOk += 1;
			const { eligible, covered, missing, excludedPreActivation } =
				e.evaluation;
			const coverageRatio = eligible === 0 ? null : covered / eligible;
			if (coverageRatio !== null) {
				ports.metrics?.setCoverageRatio(
					{
						tenant: tenantLabel(e.tenant.billingAccountId),
						target: wallet,
						policy: e.tenant.policy,
					},
					coverageRatio,
				);
			} else {
				clearTenant(e.tenant);
			}
			// Which contract emitted this tenant's undecided trades (known and
			// unknown), one count per tx per distinct emitter.
			const undecidedByEmitter: Record<string, number> = {};
			let undecidedReceiptsUnread = 0;
			for (const t of missing) {
				const emitters = emittersByTx.get(t.txHash);
				if (!emitters) {
					undecidedReceiptsUnread += 1;
					continue;
				}
				for (const address of emitters) {
					undecidedByEmitter[address] = (undecidedByEmitter[address] ?? 0) + 1;
				}
			}
			logger.info(
				{
					...base,
					phase: "hour_closed",
					trades_total: eligible + excludedPreActivation,
					trades: eligible,
					covered,
					missing: missing.length,
					coverage_ratio: coverageRatio,
					missing_ratio: coverageRatio === null ? null : 1 - coverageRatio,
					excluded_pre_activation: excludedPreActivation,
					activity_pages: walk.pages,
					missing_tx_sample: missing
						.slice(0, COVERAGE_MISSING_SAMPLE)
						.map((t) => t.txHash),
					receipts_enabled: ports.readOrderFilledEmitters !== undefined,
					receipts_cap: COVERAGE_MAX_RECEIPT_READS_PER_TARGET,
					receipts_truncated: receiptsTruncated,
					receipts_read: receiptsRead,
					receipts_failed: receiptsFailed,
					receipts_no_order_filled: receiptsNoOrderFilled,
					undecided_target_txs: undecided.size,
					undecided_by_emitter: undecidedByEmitter,
					undecided_receipts_unread: undecidedReceiptsUnread,
					unknown_exchange: unknownExchange,
				},
				"mirror coverage canary closed an hour",
			);
		}
	}
	return outcome;
}
