// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/runtime/control-runtime`
 * Purpose: Leader-only control store and runtime for `poly.rewards-maker` v0.
 *   Polls `poly_algorithm_controls` strictly for `algorithm_id = 'poly.rewards-maker'`,
 *   boots/stops account lanes, cancels and recovers unresolved `poly.rewards-maker`
 *   orders on stop/disable with full `final_order_observation` and trade-history
 *   accounting, and publishes `ENABLED`/`STOPPING`/`STOPPED`/`UNCONFIRMED`
 *   observations + slate snapshots to `poly_algorithm_observations`.
 * Scope: Self-contained runtime. Zero cross-family imports, zero raw planner imports.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071339
 * @public
 */

import type { Database } from "@cogni/db-client";
import type {
	CancelOrderOutcome,
	GetOrderResult,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import type { PolyAlgorithmSlate } from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import {
	extractVenueFillRole,
	finalCancellationObservation,
	isFillAccountingPendingError,
	type LedgerMode,
	type LedgerRow,
	type OrderLedger,
	ownTradesInput,
	PAPER_SIMULATOR_LOST_REASON,
	paperSavedFillTerminal,
	tradeHistoryZeroObservation,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import { hashCanonical } from "../../registry";
import {
	REWARDS_MAKER_PLANNER_DIGEST,
	REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
} from "./runtime";

export const REWARDS_MAKER_HEARTBEAT_INTERVAL_MS = 10_000;
const ORPHAN_SWEEP_INTERVAL_MS = 60_000;
const CONTROL_READ_TIMEOUT_MS = 2_500;
const MAX_RECOVERY_PAGES = 5;
const RECOVERY_PAGE_LIMIT = 100;
const TRADE_READ_SLACK_SEC = 60;
const ZERO_FILL_SETTLE_MS = 30_000;
const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const MARKET_ID_PREFIXES = ["poly:", "prediction-market:polymarket:"] as const;

export type RewardsMakerControlSql = (
	strings: TemplateStringsArray,
	...values: unknown[]
) => Promise<unknown[]>;

export type RewardsMakerLeaderReader = {
	readMakerControls<T>(query: (client: RewardsMakerControlSql) => T): T;
};

export interface RewardsMakerControlRow {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId: string;
	readonly desiredEnabled: boolean;
	readonly revision: number;
	readonly enabledRevision: number | null;
	readonly config: unknown;
	readonly riskStart: Date;
	readonly updatedAt: Date;
}

export interface RewardsMakerStopExecutor {
	cancelOrderWithOutcome(orderId: string): Promise<CancelOrderOutcome>;
	getOrder(orderId: string): Promise<GetOrderResult>;
	getOrderFillsFromTrades?(
		orderId: string,
		query: OrderTradeFillsQuery,
	): Promise<OrderTradeFills>;
	listOpenOrders?(): Promise<Array<{ orderId: string }>>;
}

export interface RewardsMakerLaneControlHandle {
	activeConditionIds?(): readonly string[];
	hasInitialPollCompleted?(): boolean;
	stop(mode?: "handover"): Promise<void>;
}

export interface RewardsMakerBootHelpers {
	readonly isEnabled: () => boolean;
	readonly reportSlate: (slate: PolyAlgorithmSlate) => void;
}

export interface RewardsMakerControlRuntimeDeps {
	readonly db: Database;
	readonly readDb: Database;
	readonly environment: string;
	readonly leaderEpoch: number;
	readonly buildSha: string;
	readonly current: () => boolean;
	readonly leaderSession?: () => RewardsMakerLeaderReader | null;
	readonly ledger: OrderLedger;
	readonly resolveVenue: (
		billingAccountId: string,
	) => Promise<LedgerMode | null>;
	readonly readOpenOrders?: (
		billingAccountId: string,
	) => Promise<Array<{ orderId: string }>>;
	readonly executor: (
		billingAccountId: string,
		venue: LedgerMode,
	) => Promise<RewardsMakerStopExecutor>;
	readonly bootLane: (
		control: RewardsMakerControlRow,
		helpers: RewardsMakerBootHelpers,
	) => Promise<RewardsMakerLaneControlHandle | undefined>;
	readonly emit: (fields: Record<string, unknown>, message: string) => void;
	readonly emitWarn?: (
		fields: Record<string, unknown>,
		message: string,
	) => void;
	readonly plannerDigest?: string;
	readonly intervalMs?: number;
	readonly orphanSweepIntervalMs?: number;
	readonly now?: () => number;
}

export interface RewardsMakerControlRuntimeHandle {
	stop(mode?: "handover"): Promise<void>;
}

function controlTimestamp(value: string | Date): Date {
	const date = value instanceof Date ? value : new Date(value);
	if (!Number.isFinite(date.getTime())) {
		throw new Error("invalid_rewards_control_timestamp");
	}
	return date;
}

function extractConditionId(row: Pick<LedgerRow, "attributes">): string | null {
	const direct = row.attributes?.condition_id;
	if (typeof direct === "string" && CONDITION_ID_RE.test(direct)) return direct;
	const market = row.attributes?.market_id;
	if (typeof market === "string") {
		const prefix = MARKET_ID_PREFIXES.find((p) => market.startsWith(p));
		const candidate = prefix ? market.slice(prefix.length) : market;
		if (CONDITION_ID_RE.test(candidate)) return candidate;
	}
	return null;
}

function safeErrorCode(error: unknown): string {
	if (error instanceof Error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && /^[a-z0-9_]+$/i.test(code)) return code;
		return error.name.slice(0, 64) || "error";
	}
	return "unknown";
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(
				Object.assign(new Error("rewards_control_read_timeout"), {
					code: "timeout",
				}),
			);
		}, ms);
	});
	return Promise.race([promise, deadline]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

function priorRecoveryAttempts(row: LedgerRow): number {
	const block = row.attributes?.maker_recovery;
	if (!block || typeof block !== "object") return 0;
	const attempts = (block as { attempts?: unknown }).attempts;
	return typeof attempts === "number" && Number.isFinite(attempts)
		? Math.max(0, Math.floor(attempts))
		: 0;
}

function priorFirstUnresolvedAt(row: LedgerRow, fallbackIso: string): string {
	const block = row.attributes?.maker_recovery;
	if (!block || typeof block !== "object") return fallbackIso;
	const ts = (block as { first_unresolved_at?: unknown }).first_unresolved_at;
	return typeof ts === "string" && ts.length > 0 ? ts : fallbackIso;
}

function hasPositiveFill(receipt: {
	readonly status: string;
	readonly filled_size_usdc: number;
	readonly total_shares?: number | undefined;
	readonly attributes?: Record<string, unknown> | undefined;
}): boolean {
	if (receipt.status === "partial") return true;
	if (
		typeof receipt.filled_size_usdc === "number" &&
		receipt.filled_size_usdc > 0
	) {
		return true;
	}
	if (typeof receipt.total_shares === "number" && receipt.total_shares > 0) {
		return true;
	}
	const rawMatched = receipt.attributes?.sizeMatched;
	const matched =
		typeof rawMatched === "number" || typeof rawMatched === "string"
			? Number(rawMatched)
			: 0;
	return Number.isFinite(matched) && matched > 0;
}

function hasCancelAck(
	row: LedgerRow,
	billingAccountId: string,
	mode: LedgerMode,
	orderId: string,
): boolean {
	const raw = row.attributes?.maker_cancel_ack;
	if (!raw || typeof raw !== "object") return false;
	const ack = raw as Record<string, unknown>;
	return (
		ack.source === "venue_cancel_ack" &&
		ack.billing_account_id === billingAccountId &&
		ack.mode === mode &&
		ack.order_id === orderId &&
		typeof ack.observed_at === "string" &&
		ack.observed_at.length > 0
	);
}

export function startRewardsMakerControlRuntime(
	deps: RewardsMakerControlRuntimeDeps,
): RewardsMakerControlRuntimeHandle {
	const now = deps.now ?? Date.now;
	const intervalMs = deps.intervalMs ?? REWARDS_MAKER_HEARTBEAT_INTERVAL_MS;
	const orphanSweepIntervalMs =
		deps.orphanSweepIntervalMs ?? ORPHAN_SWEEP_INTERVAL_MS;
	const plannerDigest = deps.plannerDigest ?? REWARDS_MAKER_PLANNER_DIGEST;
	const emitWarn = deps.emitWarn ?? deps.emit;

	type StopReason = "quote_session_stopped" | "rewards_orphan_swept";
	type ActiveLaneEntry = {
		revision: number;
		handle: RewardsMakerLaneControlHandle;
	};

	const activeLanes = new Map<string, ActiveLaneEntry>();
	const lastObserved = new Map<
		string,
		{
			revision: number;
			status: "ENABLED" | "STOPPING" | "STOPPED" | "UNCONFIRMED";
		}
	>();
	const latestControls = new Map<string, RewardsMakerControlRow>();
	const lastSlateDigest = new Map<string, string>();
	const pendingSlates = new Map<
		string,
		{ revision: number; slate: PolyAlgorithmSlate }
	>();
	const stopInFlight = new Set<string>();
	const orphanSweepInFlight = new Set<string>();
	const lastOrphanSweepAt = new Map<string, number>();
	const firstSweepDone = new Set<string>();

	let stopped = false;
	let ticking = false;

	async function readControls(): Promise<RewardsMakerControlRow[]> {
		const query = (client: RewardsMakerControlSql) =>
			client`select c.billing_account_id, c.environment, c.algorithm_id, c.desired_enabled, c.revision, c.enabled_revision, c.config, c.risk_start, c.updated_at
from poly_algorithm_controls c
where c.algorithm_id = ${REWARDS_MAKER_RUNTIME_ALGORITHM_ID} and c.environment = ${deps.environment}
order by c.updated_at desc limit 100`;

		let rows: unknown[];
		const leader = deps.leaderSession?.() ?? null;
		if (leader) {
			try {
				rows = await withTimeout(
					leader.readMakerControls(query),
					CONTROL_READ_TIMEOUT_MS,
				);
			} catch {
				rows = await withTimeout(
					query(deps.readDb.$client as unknown as RewardsMakerControlSql),
					CONTROL_READ_TIMEOUT_MS,
				);
			}
		} else {
			rows = await withTimeout(
				query(deps.readDb.$client as unknown as RewardsMakerControlSql),
				CONTROL_READ_TIMEOUT_MS,
			);
		}

		return (
			rows as Array<{
				billing_account_id: string;
				environment: string;
				algorithm_id: string;
				desired_enabled: number;
				revision: number;
				enabled_revision: number | null;
				config: unknown;
				risk_start: string | Date;
				updated_at: string | Date;
			}>
		).map((row) => ({
			billingAccountId: row.billing_account_id,
			environment: row.environment,
			algorithmId: row.algorithm_id,
			desiredEnabled: row.desired_enabled === 1,
			revision: row.revision,
			enabledRevision: row.enabled_revision ?? null,
			config: row.config,
			riskStart: controlTimestamp(row.risk_start),
			updatedAt: controlTimestamp(row.updated_at),
		}));
	}

	async function writeObservation(args: {
		readonly billingAccountId: string;
		readonly observedRevision: number;
		readonly stopStatus: "ENABLED" | "STOPPING" | "STOPPED" | "UNCONFIRMED";
	}): Promise<void> {
		const observedAtIso = new Date(now()).toISOString();
		await deps.db.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, planner_digest, stop_status, observed_at)
select billing_account_id, environment, algorithm_id, revision, ${deps.leaderEpoch}, ${deps.buildSha}, ${plannerDigest}, ${args.stopStatus}, ${observedAtIso}::timestamptz
from poly_algorithm_controls
where billing_account_id = ${args.billingAccountId}
  and environment = ${deps.environment}
  and algorithm_id = ${REWARDS_MAKER_RUNTIME_ALGORITHM_ID}
  and revision = ${args.observedRevision}
on conflict (billing_account_id, environment, algorithm_id) do update
set observed_revision = excluded.observed_revision,
    leader_epoch = excluded.leader_epoch,
    build_sha = excluded.build_sha,
    planner_digest = excluded.planner_digest,
    stop_status = excluded.stop_status,
    observed_at = excluded.observed_at
where poly_algorithm_observations.observed_revision <= excluded.observed_revision
  and poly_algorithm_observations.observed_at <= excluded.observed_at`);

		const prev = lastObserved.get(args.billingAccountId);
		if (
			!prev ||
			prev.revision !== args.observedRevision ||
			prev.status !== args.stopStatus
		) {
			lastObserved.set(args.billingAccountId, {
				revision: args.observedRevision,
				status: args.stopStatus,
			});
			deps.emit(
				{
					event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
					billing_account_id: args.billingAccountId,
					environment: deps.environment,
					algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
					revision: args.observedRevision,
					stop_status: args.stopStatus,
					planner_digest: plannerDigest,
				},
				"rewards-maker control state updated",
			);
		}

		const pending = pendingSlates.get(args.billingAccountId);
		if (pending && pending.revision === args.observedRevision) {
			try {
				await writeSlate({
					billingAccountId: args.billingAccountId,
					observedRevision: pending.revision,
					slate: pending.slate,
				});
			} catch {
				// Keep pending for retry on next heartbeat without failing writeObservation.
			}
		}
	}

	async function writeObservations(
		items: readonly {
			readonly billingAccountId: string;
			readonly observedRevision: number;
			readonly stopStatus: "ENABLED" | "STOPPING" | "STOPPED" | "UNCONFIRMED";
		}[],
	): Promise<void> {
		if (items.length === 0) return;
		const deduped = new Map<
			string,
			{
				readonly billingAccountId: string;
				readonly observedRevision: number;
				readonly stopStatus: "ENABLED" | "STOPPING" | "STOPPED" | "UNCONFIRMED";
			}
		>();
		for (const item of items) {
			deduped.set(item.billingAccountId, item);
		}
		const batch = [...deduped.values()];
		const observedAtIso = new Date(now()).toISOString();
		const rows = JSON.stringify(
			batch.map((item) => ({
				billing_account_id: item.billingAccountId,
				environment: deps.environment,
				algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
				observed_revision: item.observedRevision,
				leader_epoch: deps.leaderEpoch,
				build_sha: deps.buildSha,
				planner_digest: plannerDigest,
				stop_status: item.stopStatus,
				observed_at: observedAtIso,
			})),
		);
		await deps.db.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, planner_digest, stop_status, observed_at)
select c.billing_account_id, c.environment, c.algorithm_id, c.revision, v.leader_epoch, v.build_sha, v.planner_digest, v.stop_status, v.observed_at
from jsonb_to_recordset(${rows}::jsonb) as v(billing_account_id text, environment text, algorithm_id text, observed_revision integer, leader_epoch integer, build_sha text, planner_digest text, stop_status text, observed_at timestamptz)
join poly_algorithm_controls c on c.billing_account_id = v.billing_account_id and c.environment = v.environment and c.algorithm_id = v.algorithm_id and c.revision = v.observed_revision
on conflict (billing_account_id, environment, algorithm_id) do update
set observed_revision = excluded.observed_revision,
    leader_epoch = excluded.leader_epoch,
    build_sha = excluded.build_sha,
    planner_digest = excluded.planner_digest,
    stop_status = excluded.stop_status,
    observed_at = excluded.observed_at
where poly_algorithm_observations.observed_revision <= excluded.observed_revision
  and poly_algorithm_observations.observed_at <= excluded.observed_at`);

		for (const item of batch) {
			const prev = lastObserved.get(item.billingAccountId);
			if (
				!prev ||
				prev.revision !== item.observedRevision ||
				prev.status !== item.stopStatus
			) {
				lastObserved.set(item.billingAccountId, {
					revision: item.observedRevision,
					status: item.stopStatus,
				});
				deps.emit(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
						billing_account_id: item.billingAccountId,
						environment: deps.environment,
						algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
						revision: item.observedRevision,
						stop_status: item.stopStatus,
						planner_digest: plannerDigest,
					},
					"rewards-maker control state updated",
				);
			}
			const pending = pendingSlates.get(item.billingAccountId);
			if (pending && pending.revision === item.observedRevision) {
				try {
					await writeSlate({
						billingAccountId: item.billingAccountId,
						observedRevision: pending.revision,
						slate: pending.slate,
					});
				} catch {
					// Keep pending for retry on next heartbeat without failing writeObservations.
				}
			}
		}
	}

	async function writeSlate(args: {
		readonly billingAccountId: string;
		readonly observedRevision: number;
		readonly slate: PolyAlgorithmSlate;
	}): Promise<void> {
		const { changedAt: _changedAt, ...digestableSlate } = args.slate;
		const slateDigest = hashCanonical(digestableSlate);
		const key = `${args.billingAccountId}:${args.observedRevision}`;
		if (lastSlateDigest.get(key) === slateDigest) {
			pendingSlates.delete(args.billingAccountId);
			return;
		}
		const result = await deps.db.execute(sql`with target as (
  select slate_digest from poly_algorithm_observations
  where billing_account_id = ${args.billingAccountId}
    and environment = ${deps.environment}
    and algorithm_id = ${REWARDS_MAKER_RUNTIME_ALGORITHM_ID}
    and observed_revision = ${args.observedRevision}
), upd as (
  update poly_algorithm_observations
  set slate = ${JSON.stringify(args.slate)}::jsonb,
      slate_digest = ${slateDigest}
  where billing_account_id = ${args.billingAccountId}
    and environment = ${deps.environment}
    and algorithm_id = ${REWARDS_MAKER_RUNTIME_ALGORITHM_ID}
    and observed_revision = ${args.observedRevision}
    and slate_digest is distinct from ${slateDigest}
  returning 1 as updated
)
select exists(select 1 from target) as row_exists, exists(select 1 from upd) as updated`);
		const first = Array.isArray(result)
			? (result[0] as
					| { row_exists?: boolean; updated?: number | boolean }
					| undefined)
			: undefined;
		if (
			first?.row_exists === true ||
			first?.updated === true ||
			first?.updated === 1
		) {
			lastSlateDigest.set(key, slateDigest);
			pendingSlates.delete(args.billingAccountId);
		} else {
			// Observation row may not exist yet (initial pollNow during bootLane).
			pendingSlates.set(args.billingAccountId, {
				revision: args.observedRevision,
				slate: args.slate,
			});
		}
	}

	async function stopActiveLane(
		billingAccountId: string,
		mode?: "handover",
	): Promise<void> {
		const existing = activeLanes.get(billingAccountId);
		if (!existing) return;
		activeLanes.delete(billingAccountId);
		lastOrphanSweepAt.delete(billingAccountId);
		firstSweepDone.delete(billingAccountId);
		await existing.handle.stop(mode);
	}

	function createModeHelpers(
		billingAccountId: string,
		mode: LedgerMode,
	): {
		getOpenIds: (exec: RewardsMakerStopExecutor) => Promise<Set<string>> | null;
		tryResolveFromTrades: (args: {
			readonly row: LedgerRow;
			readonly orderId: string;
			readonly exec: RewardsMakerStopExecutor;
			readonly cancelProven: boolean;
			readonly isNotFound: boolean;
			readonly pendingFillAccounting: boolean;
			readonly observedAt: string;
			readonly stopReason: StopReason;
		}) => Promise<boolean>;
		recordBlock: (
			row: LedgerRow,
			orderId: string,
			observedAt: string,
			lastErrorCode: string,
		) => Promise<void>;
	} {
		let openIdsPromise: Promise<Set<string>> | null = null;

		const getOpenIds = (exec: RewardsMakerStopExecutor) => {
			const reader =
				mode === "live" && deps.readOpenOrders
					? () => deps.readOpenOrders?.(billingAccountId) ?? Promise.reject()
					: exec.listOpenOrders
						? () => exec.listOpenOrders?.() ?? Promise.reject()
						: null;
			if (!reader) return null;
			openIdsPromise ??= reader().then(
				(orders) => new Set(orders.map((o) => o.orderId)),
			);
			return openIdsPromise;
		};

		const tryResolveFromTrades = async (args: {
			readonly row: LedgerRow;
			readonly orderId: string;
			readonly exec: RewardsMakerStopExecutor;
			readonly cancelProven: boolean;
			readonly isNotFound: boolean;
			readonly pendingFillAccounting: boolean;
			readonly observedAt: string;
			readonly stopReason: StopReason;
		}): Promise<boolean> => {
			if (
				mode !== "live" ||
				!args.exec.getOrderFillsFromTrades ||
				(!args.isNotFound && !args.pendingFillAccounting)
			) {
				return false;
			}
			const conditionId = extractConditionId(args.row);
			const openPromise = getOpenIds(args.exec);
			if (!conditionId || !openPromise) return false;
			try {
				const openIds = await openPromise;
				if (openIds.has(args.orderId)) return false;
				const createdMs =
					args.row.created_at instanceof Date
						? args.row.created_at.getTime()
						: Number.NaN;
				const fills = await args.exec.getOrderFillsFromTrades(args.orderId, {
					market: conditionId,
					...(Number.isFinite(createdMs)
						? {
								afterSec: Math.floor(createdMs / 1000) - TRADE_READ_SLACK_SEC,
							}
						: {}),
				});
				if (fills.orderId !== args.orderId) return false;
				if (fills.filledShares > 0) {
					await deps.ledger.updateStatus({
						client_order_id: args.row.client_order_id,
						order_id: args.orderId,
						status: "filled",
						filled_size_usdc: fills.filledUsdc,
						...(fills.fillPrice !== null
							? { fill_price: fills.fillPrice }
							: {}),
						total_shares: fills.filledShares,
						realized_fill_source: "clob_associated_trades",
						...(fills.executionRole
							? { venue_fill_role: fills.executionRole }
							: {}),
						...(fills.trades ? { trades: fills.trades } : {}),
						reason: args.stopReason,
						hot: true,
					});
					return true;
				}
				if (!args.isNotFound || args.pendingFillAccounting) return false;
				const updatedMs =
					args.row.updated_at instanceof Date
						? args.row.updated_at.getTime()
						: Number.NaN;
				const settledQuiet =
					Number.isFinite(updatedMs) &&
					now() - updatedMs >= ZERO_FILL_SETTLE_MS;
				if (!args.cancelProven && !settledQuiet) return false;
				await deps.ledger.updateStatus({
					client_order_id: args.row.client_order_id,
					order_id: args.orderId,
					status: "canceled",
					filled_size_usdc: 0,
					final_order_observation: tradeHistoryZeroObservation(
						args.orderId,
						args.observedAt,
					),
					reason: args.stopReason,
					hot: true,
				});
				return true;
			} catch {
				return false;
			}
		};

		const recordBlock = async (
			row: LedgerRow,
			orderId: string,
			observedAt: string,
			lastErrorCode: string,
		) => {
			await deps.ledger
				.recordMakerRecovery?.({
					billingAccountId,
					mode,
					clientOrderId: row.client_order_id,
					orderId,
					algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
					recovery: {
						state: "blocked_open_or_unreadable",
						attempts: priorRecoveryAttempts(row) + 1,
						first_unresolved_at: priorFirstUnresolvedAt(row, observedAt),
						last_error_code: lastErrorCode,
						observed_at: observedAt,
					},
				})
				.catch(() => {});
		};

		return { getOpenIds, tryResolveFromTrades, recordBlock };
	}

	async function cancelAndRecoverRow(args: {
		readonly billingAccountId: string;
		readonly mode: LedgerMode;
		readonly row: LedgerRow;
		readonly orderId: string;
		readonly executor: RewardsMakerStopExecutor;
		readonly observedAt: string;
		readonly stopReason: StopReason;
		readonly tryResolveFromTrades: ReturnType<
			typeof createModeHelpers
		>["tryResolveFromTrades"];
		readonly recordBlock: ReturnType<typeof createModeHelpers>["recordBlock"];
		readonly canCancel?: () => boolean;
	}): Promise<"resolved" | "unresolved" | "error" | "aborted"> {
		const {
			billingAccountId,
			mode,
			row,
			orderId,
			executor,
			observedAt,
			stopReason,
			tryResolveFromTrades,
			recordBlock,
			canCancel,
		} = args;
		try {
			let cancelProven = hasCancelAck(row, billingAccountId, mode, orderId);
			let cancelOutcome: CancelOrderOutcome | null = null;
			if (!cancelProven) {
				if (canCancel && !canCancel()) return "aborted";
				cancelOutcome = await executor
					.cancelOrderWithOutcome(orderId)
					.catch(() => null);
				if (cancelOutcome?.status === "canceled") {
					await deps.ledger.recordMakerCancelAck?.({
						billingAccountId,
						mode,
						clientOrderId: row.client_order_id,
						orderId,
						observedAt,
						algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
					});
					cancelProven = true;
				}
			}

			let pendingFillAccounting = false;
			const orderRead = await executor.getOrder(orderId).catch((err) => {
				pendingFillAccounting = isFillAccountingPendingError(err);
				return null;
			});

			if (
				orderRead &&
				"found" in orderRead &&
				orderRead.found.order_id !== orderId
			) {
				await recordBlock(row, orderId, observedAt, "identity_mismatch");
				return "unresolved";
			}

			if (
				orderRead &&
				"found" in orderRead &&
				hasPositiveFill(orderRead.found) &&
				orderRead.found.status !== "filled" &&
				orderRead.found.status !== "canceled"
			) {
				pendingFillAccounting = true;
			}

			if (
				orderRead &&
				"found" in orderRead &&
				(orderRead.found.status === "filled" ||
					orderRead.found.status === "canceled")
			) {
				const receipt = orderRead.found;
				const fillSource = receipt.attributes?.realizedFillSource;
				const realizedFillSource =
					fillSource === "clob_associated_trades" ||
					fillSource === "paper_order_receipt"
						? fillSource
						: mode === "paper" && fillSource === undefined
							? ("paper_order_receipt" as const)
							: undefined;
				const venueFillRole =
					realizedFillSource === "clob_associated_trades"
						? extractVenueFillRole(receipt.attributes)
						: undefined;
				const finalObservation =
					receipt.status === "canceled"
						? finalCancellationObservation(row, receipt, observedAt)
						: undefined;
				const needsTradeFallback =
					receipt.status === "canceled" && finalObservation === undefined;
				if (needsTradeFallback && hasPositiveFill(receipt)) {
					pendingFillAccounting = true;
				}
				if (!needsTradeFallback) {
					try {
						await deps.ledger.updateStatus({
							client_order_id: row.client_order_id,
							order_id: orderId,
							status: receipt.status,
							filled_size_usdc: receipt.filled_size_usdc,
							...(receipt.fill_price !== undefined
								? { fill_price: receipt.fill_price }
								: {}),
							...(receipt.total_shares !== undefined
								? { total_shares: receipt.total_shares }
								: {}),
							...(receipt.fees_usdc !== undefined
								? { fees_usdc: receipt.fees_usdc }
								: {}),
							...(realizedFillSource
								? { realized_fill_source: realizedFillSource }
								: {}),
							...(venueFillRole ? { venue_fill_role: venueFillRole } : {}),
							...ownTradesInput(receipt.attributes),
							...(finalObservation
								? { final_order_observation: finalObservation }
								: {}),
							reason: stopReason,
							hot: true,
						});
						return "resolved";
					} catch (err) {
						if (
							!isFillAccountingPendingError(err) &&
							!/ledger_final_accounting_unconfirmed/.test(
								err instanceof Error ? err.message : String(err),
							)
						) {
							throw err;
						}
						pendingFillAccounting = true;
					}
				}
			}

			const isNotFound =
				orderRead !== null &&
				"status" in orderRead &&
				orderRead.status === "not_found";
			if (isNotFound && mode === "paper" && orderRead.simulatorLost) {
				const lostTerminal = paperSavedFillTerminal(
					row,
					orderId,
					observedAt,
					PAPER_SIMULATOR_LOST_REASON,
					orderRead.simulatorLost,
				);
				if (lostTerminal) {
					await deps.ledger.updateStatus({ ...lostTerminal, hot: true });
					return "resolved";
				}
			}

			const settledByTrades = await tryResolveFromTrades({
				row,
				orderId,
				exec: executor,
				cancelProven,
				isNotFound,
				pendingFillAccounting,
				observedAt,
				stopReason,
			});
			if (settledByTrades) return "resolved";

			const lastCode = pendingFillAccounting
				? "fill_accounting_pending"
				: cancelOutcome?.status === "not_canceled"
					? "not_canceled"
					: isNotFound
						? "not_found_unverified"
						: (cancelOutcome?.status ?? "read_unconfirmed");
			await recordBlock(row, orderId, observedAt, lastCode);
			return "unresolved";
		} catch (error) {
			await recordBlock(row, orderId, observedAt, safeErrorCode(error));
			return "error";
		}
	}

	async function recoverStoppedOrders(
		billingAccountId: string,
	): Promise<"STOPPED" | "STOPPING" | "UNCONFIRMED"> {
		const listPage = deps.ledger.listMakerRecoveryPage;
		if (!listPage) return "UNCONFIRMED";
		const venue = await deps.resolveVenue(billingAccountId).catch(() => null);
		const modesToCheck: readonly LedgerMode[] = venue
			? [venue, venue === "live" ? "paper" : "live"]
			: ["live", "paper"];

		let unresolvedCount = 0;
		let readError = false;
		let hasMorePages = false;

		for (const mode of modesToCheck) {
			let after: string | undefined;
			let afterHasOrderId: boolean | undefined;
			let executor: RewardsMakerStopExecutor | null = null;
			const { tryResolveFromTrades, recordBlock } = createModeHelpers(
				billingAccountId,
				mode,
			);

			for (let pageIdx = 0; pageIdx < MAX_RECOVERY_PAGES; pageIdx += 1) {
				let rows: LedgerRow[];
				try {
					rows = await listPage({
						billingAccountId,
						mode,
						algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
						...(after !== undefined ? { after } : {}),
						...(afterHasOrderId !== undefined ? { afterHasOrderId } : {}),
					});
				} catch {
					readError = true;
					break;
				}
				if (rows.length === 0) break;

				if (!executor) {
					try {
						executor = await deps.executor(billingAccountId, mode);
					} catch {
						unresolvedCount += rows.length;
						readError = true;
						break;
					}
				}

				for (const row of rows) {
					const observedAt = new Date(now()).toISOString();
					if (!row.order_id) {
						unresolvedCount += 1;
						continue;
					}
					const outcome = await cancelAndRecoverRow({
						billingAccountId,
						mode,
						row,
						orderId: row.order_id,
						executor,
						observedAt,
						stopReason: "quote_session_stopped",
						tryResolveFromTrades,
						recordBlock,
					});
					if (outcome === "unresolved") {
						unresolvedCount += 1;
					} else if (outcome === "error") {
						unresolvedCount += 1;
						readError = true;
					}
				}

				const last = rows.at(-1);
				if (!last || rows.length < RECOVERY_PAGE_LIMIT) break;
				if (pageIdx === MAX_RECOVERY_PAGES - 1) {
					hasMorePages = true;
					break;
				}
				after = last.client_order_id;
				afterHasOrderId = last.order_id !== null;
			}
		}

		if (unresolvedCount === 0 && !readError && !hasMorePages) return "STOPPED";
		return readError ? "UNCONFIRMED" : "STOPPING";
	}

	async function sweepOrphanedOrders(
		billingAccountId: string,
		running: ActiveLaneEntry,
	): Promise<void> {
		const stillCurrent = (): boolean => {
			if (stopped || !deps.current()) return false;
			if (activeLanes.get(billingAccountId) !== running) return false;
			const latest = latestControls.get(billingAccountId);
			if (!latest?.desiredEnabled || latest.revision !== running.revision) {
				return false;
			}
			return (
				typeof running.handle.activeConditionIds === "function" &&
				running.handle.hasInitialPollCompleted?.() === true
			);
		};

		try {
			const listPage = deps.ledger.listMakerRecoveryPage;
			if (!listPage || !stillCurrent()) return;

			const venue = await deps.resolveVenue(billingAccountId).catch(() => null);
			if (!stillCurrent()) return;
			const modesToCheck: readonly LedgerMode[] = venue
				? [venue, venue === "live" ? "paper" : "live"]
				: ["live", "paper"];

			let sweptCount = 0;
			let unresolvedCount = 0;
			let hasMorePages = false;

			for (const mode of modesToCheck) {
				if (!stillCurrent()) return;
				let after: string | undefined;
				let afterHasOrderId: boolean | undefined;
				let executor: RewardsMakerStopExecutor | null = null;
				const { tryResolveFromTrades, recordBlock } = createModeHelpers(
					billingAccountId,
					mode,
				);

				for (let pageIdx = 0; pageIdx < MAX_RECOVERY_PAGES; pageIdx += 1) {
					if (!stillCurrent()) return;
					const rows = await listPage({
						billingAccountId,
						mode,
						algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
						...(after !== undefined ? { after } : {}),
						...(afterHasOrderId !== undefined ? { afterHasOrderId } : {}),
					});
					if (!stillCurrent()) return;
					if (rows.length === 0) break;

					for (const row of rows) {
						if (!stillCurrent()) return;
						const activeIds = new Set(
							(running.handle.activeConditionIds?.() ?? []).map((id) =>
								id.toLowerCase(),
							),
						);
						const rowCondId = extractConditionId(row);
						if (rowCondId !== null && activeIds.has(rowCondId.toLowerCase())) {
							continue;
						}
						if (!row.order_id) {
							unresolvedCount += 1;
							continue;
						}
						if (!executor) {
							try {
								executor = await deps.executor(billingAccountId, mode);
							} catch {
								unresolvedCount += 1;
								continue;
							}
							if (!stillCurrent()) return;
						}
						const canCancel = () => {
							if (!stillCurrent()) return false;
							const currentActive = new Set(
								(running.handle.activeConditionIds?.() ?? []).map((id) =>
									id.toLowerCase(),
								),
							);
							return !(
								rowCondId !== null && currentActive.has(rowCondId.toLowerCase())
							);
						};
						const outcome = await cancelAndRecoverRow({
							billingAccountId,
							mode,
							row,
							orderId: row.order_id,
							executor,
							observedAt: new Date(now()).toISOString(),
							stopReason: "rewards_orphan_swept",
							tryResolveFromTrades,
							recordBlock,
							canCancel,
						});
						if (outcome === "aborted") return;
						if (outcome === "resolved") {
							sweptCount += 1;
						} else {
							unresolvedCount += 1;
						}
					}

					const last = rows.at(-1);
					if (!last || rows.length < RECOVERY_PAGE_LIMIT) break;
					if (pageIdx === MAX_RECOVERY_PAGES - 1) {
						hasMorePages = true;
						break;
					}
					after = last.client_order_id;
					afterHasOrderId = last.order_id !== null;
				}
			}

			if (!stillCurrent()) return;
			const isFirst = !firstSweepDone.has(billingAccountId);
			firstSweepDone.add(billingAccountId);
			if (isFirst || sweptCount > 0 || unresolvedCount > 0 || hasMorePages) {
				deps.emit(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
						billing_account_id: billingAccountId,
						environment: deps.environment,
						algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
						revision: running.revision,
						phase: "orphan_sweep",
						swept_count: sweptCount,
						unresolved_count: unresolvedCount,
						active_conditions_count:
							running.handle.activeConditionIds?.().length ?? 0,
						has_more_pages: hasMorePages,
					},
					"rewards-maker orphan sweep completed",
				);
			}
		} catch (error) {
			emitWarn(
				{
					event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
					billing_account_id: billingAccountId,
					environment: deps.environment,
					algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
					revision: running.revision,
					phase: "orphan_sweep_failed",
					error_code: safeErrorCode(error),
				},
				"rewards-maker orphan sweep failed",
			);
		} finally {
			orphanSweepInFlight.delete(billingAccountId);
		}
	}

	function maybeLaunchOrphanSweep(
		control: RewardsMakerControlRow,
		running: ActiveLaneEntry,
	): void {
		if (!deps.ledger.listMakerRecoveryPage) return;
		if (typeof running.handle.activeConditionIds !== "function") return;
		if (running.handle.hasInitialPollCompleted?.() !== true) return;
		if (orphanSweepInFlight.has(control.billingAccountId)) return;
		const lastAt = lastOrphanSweepAt.get(control.billingAccountId);
		const currentMs = now();
		if (lastAt !== undefined && currentMs - lastAt < orphanSweepIntervalMs) {
			return;
		}
		lastOrphanSweepAt.set(control.billingAccountId, currentMs);
		orphanSweepInFlight.add(control.billingAccountId);
		void sweepOrphanedOrders(control.billingAccountId, running);
	}

	async function reconcileControl(
		control: RewardsMakerControlRow,
		dueEnabledHeartbeats: Array<{
			readonly billingAccountId: string;
			readonly observedRevision: number;
			readonly stopStatus: "ENABLED";
		}>,
	): Promise<void> {
		if (stopped || !deps.current()) return;
		latestControls.set(control.billingAccountId, control);

		if (control.desiredEnabled) {
			const running = activeLanes.get(control.billingAccountId);
			if (running && running.revision === control.revision) {
				dueEnabledHeartbeats.push({
					billingAccountId: control.billingAccountId,
					observedRevision: control.revision,
					stopStatus: "ENABLED",
				});
				maybeLaunchOrphanSweep(control, running);
				return;
			}
			if (running) {
				await stopActiveLane(control.billingAccountId);
			}
			const helpers: RewardsMakerBootHelpers = {
				isEnabled: () => {
					if (stopped || !deps.current()) return false;
					const latest = latestControls.get(control.billingAccountId);
					return (
						latest?.desiredEnabled === true &&
						latest.revision === control.revision
					);
				},
				reportSlate: (slate) => {
					if (stopped || !deps.current()) return;
					void writeSlate({
						billingAccountId: control.billingAccountId,
						observedRevision: control.revision,
						slate,
					}).catch(() => {});
				},
			};
			try {
				const handle = await deps.bootLane(control, helpers);
				if (stopped || !deps.current()) {
					if (handle) await handle.stop("handover");
					return;
				}
				const latest = latestControls.get(control.billingAccountId);
				if (!latest?.desiredEnabled || latest.revision !== control.revision) {
					if (handle) await handle.stop();
					return;
				}
				if (!handle) {
					await writeObservation({
						billingAccountId: control.billingAccountId,
						observedRevision: control.revision,
						stopStatus: "UNCONFIRMED",
					});
					return;
				}
				lastOrphanSweepAt.delete(control.billingAccountId);
				firstSweepDone.delete(control.billingAccountId);
				const entry: ActiveLaneEntry = {
					revision: control.revision,
					handle,
				};
				activeLanes.set(control.billingAccountId, entry);
				await writeObservation({
					billingAccountId: control.billingAccountId,
					observedRevision: control.revision,
					stopStatus: "ENABLED",
				});
				maybeLaunchOrphanSweep(control, entry);
			} catch (error) {
				emitWarn(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
						billing_account_id: control.billingAccountId,
						environment: deps.environment,
						algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
						revision: control.revision,
						phase: "boot_failed",
						error_code: safeErrorCode(error),
					},
					"rewards-maker lane boot failed",
				);
				await writeObservation({
					billingAccountId: control.billingAccountId,
					observedRevision: control.revision,
					stopStatus: "UNCONFIRMED",
				}).catch(() => {});
			}
			return;
		}

		// desiredEnabled === false: stop lane and verify 0 unresolved rows.
		const prevObserved = lastObserved.get(control.billingAccountId);
		if (
			!activeLanes.has(control.billingAccountId) &&
			prevObserved?.revision === control.revision &&
			prevObserved.status === "STOPPED"
		) {
			return;
		}
		if (stopInFlight.has(control.billingAccountId)) return;
		stopInFlight.add(control.billingAccountId);
		try {
			if (activeLanes.has(control.billingAccountId)) {
				await writeObservation({
					billingAccountId: control.billingAccountId,
					observedRevision: control.revision,
					stopStatus: "STOPPING",
				});
				await stopActiveLane(control.billingAccountId);
			}
			const stopStatus = await recoverStoppedOrders(control.billingAccountId);
			await writeObservation({
				billingAccountId: control.billingAccountId,
				observedRevision: control.revision,
				stopStatus,
			});
		} catch (error) {
			emitWarn(
				{
					event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
					billing_account_id: control.billingAccountId,
					environment: deps.environment,
					algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
					revision: control.revision,
					phase: "stop_failed",
					error_code: safeErrorCode(error),
				},
				"rewards-maker stop recovery failed",
			);
			await writeObservation({
				billingAccountId: control.billingAccountId,
				observedRevision: control.revision,
				stopStatus: "UNCONFIRMED",
			}).catch(() => {});
		} finally {
			stopInFlight.delete(control.billingAccountId);
		}
	}

	async function tick(): Promise<void> {
		if (stopped || ticking || !deps.current()) return;
		ticking = true;
		try {
			const controls = await readControls();
			if (stopped || !deps.current()) return;
			const seen = new Set<string>();
			const dueEnabledHeartbeats: Array<{
				readonly billingAccountId: string;
				readonly observedRevision: number;
				readonly stopStatus: "ENABLED";
			}> = [];
			for (const control of controls) {
				seen.add(control.billingAccountId);
				await reconcileControl(control, dueEnabledHeartbeats);
			}
			if (dueEnabledHeartbeats.length > 0) {
				if (stopped || !deps.current()) return;
				await writeObservations(dueEnabledHeartbeats);
			}
			for (const billingAccountId of [...activeLanes.keys()]) {
				if (!seen.has(billingAccountId)) {
					await stopActiveLane(billingAccountId);
				}
			}
			for (const billingAccountId of [...lastObserved.keys()]) {
				if (!seen.has(billingAccountId)) {
					lastObserved.delete(billingAccountId);
					latestControls.delete(billingAccountId);
					pendingSlates.delete(billingAccountId);
				}
			}
		} catch (error) {
			emitWarn(
				{
					event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
					environment: deps.environment,
					algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
					phase: "poll_failed",
					error_code: safeErrorCode(error),
				},
				"rewards-maker control poll failed",
			);
		} finally {
			ticking = false;
		}
	}

	const timer = setInterval(() => {
		void tick();
	}, intervalMs);
	(timer as { unref?: () => void }).unref?.();
	void tick();

	return {
		async stop(mode) {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			const ids = [...activeLanes.keys()];
			await Promise.allSettled(
				ids.map((billingAccountId) => stopActiveLane(billingAccountId, mode)),
			);
		},
	};
}
