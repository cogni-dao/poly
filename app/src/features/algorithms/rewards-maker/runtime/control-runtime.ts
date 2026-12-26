// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/runtime/control-runtime`
 * Purpose: Leader-only control store and runtime for `poly.rewards-maker` v0.
 *   Polls `poly_algorithm_controls` strictly for `algorithm_id = 'poly.rewards-maker'`,
 *   boots/stops account lanes, cancels and recovers unresolved `poly.rewards-maker`
 *   orders on stop/disable, and publishes `ENABLED`/`STOPPING`/`STOPPED`/`UNCONFIRMED`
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
} from "@cogni/poly-market-provider";
import type { PolyAlgorithmSlate } from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { LedgerMode, LedgerRow, OrderLedger } from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import { hashCanonical } from "../../registry";
import {
	REWARDS_MAKER_PLANNER_DIGEST,
	REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
} from "./runtime";

export const REWARDS_MAKER_HEARTBEAT_INTERVAL_MS = 5_000;
const CONTROL_READ_TIMEOUT_MS = 2_500;
const MAX_RECOVERY_PAGES = 5;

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
}

export interface RewardsMakerLaneControlHandle {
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
	readonly executor: (
		billingAccountId: string,
		venue: LedgerMode,
	) => Promise<RewardsMakerStopExecutor>;
	readonly bootLane: (
		control: RewardsMakerControlRow,
		helpers: RewardsMakerBootHelpers,
	) => Promise<RewardsMakerLaneControlHandle | undefined>;
	readonly emit: (fields: Record<string, unknown>, message: string) => void;
	readonly plannerDigest?: string;
	readonly intervalMs?: number;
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

export function startRewardsMakerControlRuntime(
	deps: RewardsMakerControlRuntimeDeps,
): RewardsMakerControlRuntimeHandle {
	const now = deps.now ?? Date.now;
	const intervalMs = deps.intervalMs ?? REWARDS_MAKER_HEARTBEAT_INTERVAL_MS;
	const plannerDigest = deps.plannerDigest ?? REWARDS_MAKER_PLANNER_DIGEST;

	const activeLanes = new Map<
		string,
		{
			revision: number;
			handle: RewardsMakerLaneControlHandle;
		}
	>();
	const lastObserved = new Map<
		string,
		{
			revision: number;
			status: "ENABLED" | "STOPPING" | "STOPPED" | "UNCONFIRMED";
		}
	>();
	const latestControls = new Map<string, RewardsMakerControlRow>();
	const lastSlateDigest = new Map<string, string>();
	const stopInFlight = new Set<string>();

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
	}

	async function writeSlate(args: {
		readonly billingAccountId: string;
		readonly observedRevision: number;
		readonly slate: PolyAlgorithmSlate;
	}): Promise<void> {
		const slateDigest = hashCanonical(args.slate);
		const key = `${args.billingAccountId}:${args.observedRevision}`;
		if (lastSlateDigest.get(key) === slateDigest) return;
		lastSlateDigest.set(key, slateDigest);
		await deps.db.execute(sql`update poly_algorithm_observations
set slate = ${JSON.stringify(args.slate)}::jsonb,
    slate_digest = ${slateDigest}
where billing_account_id = ${args.billingAccountId}
  and environment = ${deps.environment}
  and algorithm_id = ${REWARDS_MAKER_RUNTIME_ALGORITHM_ID}
  and observed_revision = ${args.observedRevision}
  and slate_digest is distinct from ${slateDigest}`);
	}

	async function stopActiveLane(
		billingAccountId: string,
		mode?: "handover",
	): Promise<void> {
		const existing = activeLanes.get(billingAccountId);
		if (!existing) return;
		activeLanes.delete(billingAccountId);
		await existing.handle.stop(mode);
	}

	async function recoverStoppedOrders(
		billingAccountId: string,
	): Promise<"STOPPED" | "STOPPING" | "UNCONFIRMED"> {
		const listPage = deps.ledger.listMakerRecoveryPage;
		if (!listPage) return "UNCONFIRMED";
		const venue = await deps.resolveVenue(billingAccountId).catch(() => null);
		const modesToCheck: readonly LedgerMode[] = venue
			? [venue]
			: ["live", "paper"];

		let unresolvedCount = 0;
		let readError = false;

		for (const mode of modesToCheck) {
			let after: string | undefined;
			let afterHasOrderId: boolean | undefined;
			let executor: RewardsMakerStopExecutor | null = null;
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

				if (!venue) {
					unresolvedCount += rows.length;
					break;
				}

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
					const orderId = row.order_id;
					try {
						const cancelOutcome = await executor.cancelOrderWithOutcome(orderId);
						if (cancelOutcome.status === "canceled") {
							await deps.ledger.markCanceled({
								client_order_id: row.client_order_id,
								reason: "quote_session_stopped",
								confirmed_cancel: { order_id: orderId, observed_at: observedAt },
								maker_cancel_ack: {
									billingAccountId,
									mode,
									orderId,
									observedAt,
								},
							});
							await deps.ledger.recordMakerCancelAck?.({
								billingAccountId,
								mode,
								clientOrderId: row.client_order_id,
								orderId,
								observedAt,
								algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
							});
							continue;
						}
						const orderRead = await executor.getOrder(orderId);
						if ("status" in orderRead && orderRead.status === "not_found") {
							await deps.ledger.markCanceled({
								client_order_id: row.client_order_id,
								reason: "quote_session_stopped",
								confirmed_cancel: { order_id: orderId, observed_at: observedAt },
							});
							continue;
						}
						if ("found" in orderRead) {
							const receipt = orderRead.found;
							if (receipt.status === "canceled") {
								await deps.ledger.markCanceled({
									client_order_id: row.client_order_id,
									reason: "quote_session_stopped",
									confirmed_cancel: {
										order_id: orderId,
										observed_at: observedAt,
									},
								});
								await deps.ledger.recordMakerCancelAck?.({
									billingAccountId,
									mode,
									clientOrderId: row.client_order_id,
									orderId,
									observedAt,
									algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
								});
								continue;
							}
							if (receipt.status === "filled") {
								await deps.ledger.updateStatus({
									client_order_id: row.client_order_id,
									status: "filled",
									order_id: orderId,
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
								});
								continue;
							}
						}
						unresolvedCount += 1;
						await deps.ledger.recordMakerRecovery?.({
							billingAccountId,
							mode,
							clientOrderId: row.client_order_id,
							orderId,
							algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
							recovery: {
								state: "blocked_open_or_unreadable",
								attempts: priorRecoveryAttempts(row) + 1,
								first_unresolved_at: priorFirstUnresolvedAt(row, observedAt),
								last_error_code:
									cancelOutcome.status === "not_canceled"
										? "not_canceled"
										: cancelOutcome.status,
								observed_at: observedAt,
							},
						});
					} catch (error) {
						unresolvedCount += 1;
						readError = true;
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
									last_error_code: safeErrorCode(error),
									observed_at: observedAt,
								},
							})
							.catch(() => {});
					}
				}

				const last = rows.at(-1);
				if (!last || rows.length < 50) break;
				after = last.client_order_id;
				afterHasOrderId = last.order_id !== null;
			}
		}

		if (unresolvedCount === 0 && !readError) return "STOPPED";
		return readError ? "UNCONFIRMED" : "STOPPING";
	}

	async function reconcileControl(
		control: RewardsMakerControlRow,
	): Promise<void> {
		if (stopped || !deps.current()) return;
		latestControls.set(control.billingAccountId, control);

		if (control.desiredEnabled) {
			const running = activeLanes.get(control.billingAccountId);
			if (running && running.revision === control.revision) {
				await writeObservation({
					billingAccountId: control.billingAccountId,
					observedRevision: control.revision,
					stopStatus: "ENABLED",
				});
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
						latest !== undefined &&
						latest.desiredEnabled &&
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
				if (
					!latest ||
					!latest.desiredEnabled ||
					latest.revision !== control.revision
				) {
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
				activeLanes.set(control.billingAccountId, {
					revision: control.revision,
					handle,
				});
				await writeObservation({
					billingAccountId: control.billingAccountId,
					observedRevision: control.revision,
					stopStatus: "ENABLED",
				});
			} catch (error) {
				deps.emit(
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
			deps.emit(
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
			for (const control of controls) {
				seen.add(control.billingAccountId);
				await reconcileControl(control);
			}
			for (const billingAccountId of [...activeLanes.keys()]) {
				if (!seen.has(billingAccountId)) {
					await stopActiveLane(billingAccountId);
				}
			}
		} catch (error) {
			deps.emit(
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
