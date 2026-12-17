// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	CancelOrderOutcome,
	GetOrderResult,
	OrderIntent,
	OrderReceipt,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import {
	MAKER_HEARTBEAT_INTERVAL_MS,
	MAKER_OBSERVATION_TTL_MS,
} from "@cogni/poly-node-contracts";
import {
	type LedgerMode,
	type OrderLedger,
	type QuoteSessionStopMode,
	timedLedgerOp,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import type { MarketMakerSlateSnapshot } from "./lane/slate";
import { createMakerControlFence } from "./maker-control";
import {
	MAKER_CONTROL_READ_TIMEOUT_MS,
	type MakerControlStopStatus,
} from "./maker-control-store";
import type { MakerRuntimeStateStore } from "./maker-runtime-state-store";
import { recoverMakerOrders } from "./maker-stop-recovery";

export type MakerRuntimeControl = {
	handoverUnconfirmed?: boolean;
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	desiredEnabled: boolean;
	revision: number;
	config: unknown;
	riskStart: Date;
	updatedAt: Date;
	priorObservedRevision?: number | null;
	priorStopStatus?: MakerControlStopStatus | null;
	haltReason?: string | null;
	haltNightStartMs?: number | null;
	haltRevision?: number | null;
	haltRiskStartMs?: number | null;
	haltLossBudgetUsd?: number | null;
};

function readFailureClass(error: unknown): string {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? error.code
			: undefined;
	if (code === "57014" || code === "QUERY_CANCELLED") return "cancelled";
	if (code === "53300" || code === "53000" || code === "53400")
		return "capacity";
	if (
		code === "CONNECT_TIMEOUT" ||
		code === "CONNECTION_CLOSED" ||
		code === "CONNECTION_ENDED" ||
		code === "CONNECTION_DESTROYED"
	)
		return "connection";
	return "other";
}

type Executor = {
	placeIntent(
		intent: OrderIntent,
		fence?: () => boolean,
	): Promise<OrderReceipt>;
	cancelOrderWithOutcome(id: string): Promise<CancelOrderOutcome>;
	getOrder(id: string): Promise<GetOrderResult>;
	listOpenOrders?: () => Promise<Array<{ orderId: string }>>;
	getOrderFillsFromTrades?: (
		orderId: string,
		query: OrderTradeFillsQuery,
	) => Promise<OrderTradeFills>;
};

export type MakerObserverHandle = {
	enable(revision?: number): Promise<void>;
	disable(mode?: QuoteSessionStopMode, revision?: number): Promise<void>;
	stop(mode?: QuoteSessionStopMode): Promise<void>;
};

function canonicalPolicyKey(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map(canonicalPolicyKey).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalPolicyKey(v)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

const ORPHAN_SWEEP_INTERVAL_MS = 60_000;
const RUNTIME_STATE_PRUNE_INTERVAL_MS = 60 * 60_000;
const BOOT_BACKOFF_MAX_MS = 60_000;
/**
 * Maximum stale control-read window during which an already-running,
 * already-admitted session stays alive across transient DB blips while new
 * order dispatches stay strictly gated by the 5s `createMakerControlFence` TTL.
 */
export const MAKER_CONTROL_STALE_TEARDOWN_MS = MAKER_OBSERVATION_TTL_MS;

/** Leader-only control loop; default disabled, all admission and observation decisions fail closed. */
export function startMakerControlRuntime(deps: {
	environment: string;
	leaderEpoch: number;
	buildSha: string | undefined;
	current(): boolean;
	emit(fields: Record<string, unknown>, message: string): void;
	store: {
		listMakerControls(environment: string): Promise<MakerRuntimeControl[]>;
		repairHandover?(
			key: MakerRuntimeControl,
			revision: number,
		): Promise<boolean>;
		setObservation(
			key: {
				billingAccountId: string;
				environment: string;
				algorithmId: string;
			},
			value: {
				observedRevision: number;
				leaderEpoch: number;
				buildSha: string;
				stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
				observedAt: Date;
			},
		): Promise<void>;
		setObservationSlate?(
			key: {
				billingAccountId: string;
				environment: string;
				algorithmId: string;
			},
			value: {
				observedRevision: number;
				slateDigest: string;
				slate: Record<string, unknown>;
			},
		): Promise<boolean>;
	};
	ledger: OrderLedger;
	resolveVenue?: (account: string) => Promise<LedgerMode | null>;
	executor(account: string, venue: LedgerMode): Promise<Executor>;
	stateStore?: MakerRuntimeStateStore;
	plannerDigest?: string;
	deriveConfigHash?: (
		control: MakerRuntimeControl,
		venue: LedgerMode,
	) => string | null;
}) {
	const latestSlates = new Map<
		string,
		{
			algorithmId: string;
			snapshot: MarketMakerSlateSnapshot;
		}
	>();
	const observedRevisionByAccount = new Map<string, number>();
	const persistedSlates = new Map<
		string,
		{ revision: number; digest: string }
	>();
	const slateInFlight = new Set<string>();
	const flushSlate = (account: string) => {
		const setSlate = deps.store.setObservationSlate;
		if (!setSlate || !active() || slateInFlight.has(account)) return;
		const observedRev = observedRevisionByAccount.get(account);
		if (observedRev === undefined) return;
		const liveRev = controlsByAccount.get(account)?.revision ?? observedRev;
		if (liveRev !== observedRev) return;
		const latest = latestSlates.get(account);
		if (!latest) return;
		const persisted = persistedSlates.get(account);
		if (
			persisted &&
			persisted.revision === observedRev &&
			persisted.digest === latest.snapshot.digest
		) {
			return;
		}
		slateInFlight.add(account);
		const attemptDigest = latest.snapshot.digest;
		let succeeded = false;
		void Promise.resolve(
			setSlate(
				{
					billingAccountId: account,
					environment: deps.environment,
					algorithmId: latest.algorithmId,
				},
				{
					observedRevision: observedRev,
					slateDigest: attemptDigest,
					slate: {
						changedAt: latest.snapshot.changedAt,
						counts: latest.snapshot.counts,
						items: latest.snapshot.items,
					},
				},
			),
		)
			.then((wrote) => {
				succeeded = true;
				persistedSlates.set(account, {
					revision: observedRev,
					digest: attemptDigest,
				});
				deps.emit(
					{
						event: EVENT_NAMES.POLY_MAKER_CONTROL,
						billing_account_id: account,
						revision: observedRev,
						phase: "slate_persisted",
						offered: 1,
						written: wrote ? 1 : 0,
						skipped: wrote ? 0 : 1,
						active: latest.snapshot.counts.active,
						prepared: latest.snapshot.counts.prepared,
						eligible: latest.snapshot.counts.eligible,
					},
					"maker slate write-on-change completed",
				);
			})
			.catch((error: unknown) => {
				// Leave persistedSlates untouched so the next scan or heartbeat retries.
				deps.emit(
					{
						event: EVENT_NAMES.POLY_MAKER_CONTROL,
						billing_account_id: account,
						revision: observedRev,
						phase: "slate_persist_failed",
						error_class: readFailureClass(error),
					},
					"maker slate persistence failed",
				);
			})
			.finally(() => {
				slateInFlight.delete(account);
				if (!succeeded) return;
				const nextLatest = latestSlates.get(account);
				const nextObservedRev = observedRevisionByAccount.get(account);
				const nextPersisted = persistedSlates.get(account);
				if (
					nextLatest &&
					nextObservedRev !== undefined &&
					(nextLatest.snapshot.digest !== nextPersisted?.digest ||
						nextObservedRev !== nextPersisted?.revision)
				) {
					flushSlate(account);
				}
			});
	};
	const observe = (
		row: Pick<
			MakerRuntimeControl,
			"billingAccountId" | "environment" | "algorithmId"
		>,
		value: {
			observedRevision: number;
			stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
			observedAt: Date;
		},
	) =>
		deps.buildSha
			? Promise.resolve(
					deps.store.setObservation(
						{
							billingAccountId: row.billingAccountId,
							environment: row.environment,
							algorithmId: row.algorithmId,
						},
						{
							...value,
							leaderEpoch: deps.leaderEpoch,
							buildSha: deps.buildSha,
						},
					),
				).then(() => {
					observedRevisionByAccount.set(
						row.billingAccountId,
						value.observedRevision,
					);
					flushSlate(row.billingAccountId);
				})
			: Promise.resolve();
	const fence = createMakerControlFence();
	const stops = new Map<
		string,
		{
			revision: number;
			stop: (mode?: QuoteSessionStopMode, revision?: number) => Promise<void>;
		}
	>();
	const observers = new Map<
		string,
		{
			policyKey: string;
			revision: number;
			executionSynced: boolean;
			handle: MakerObserverHandle;
			enabling?: { revision: number; interrupted?: Promise<void> };
		}
	>();
	const busy = new Set<string>();
	const observerBusy = new Set<string>();
	// A lane can be booting, disabling or already removed for a policy
	// change when shutdown starts. Include these operations in the drain.
	const transitions = new Set<Promise<unknown>>();
	let transitionFailed = false;
	function trackTransition(operation: Promise<unknown>) {
		transitions.add(operation);
		void operation.then(
			() => transitions.delete(operation),
			() => {
				transitionFailed = true;
				transitions.delete(operation);
			},
		);
	}
	const recovering = new Map<string, number>();
	const orphanRecovering = new Set<string>();
	const acknowledging = new Set<string>();
	const inflight = new Map<string, number>();
	// Recovery belongs to this leader instance and the exact durable revision.
	const admitted = new Map<string, number>();
	const controlsByAccount = new Map<string, MakerRuntimeControl>();
	const recoveryBackoff = new Map<
		string,
		{
			revision: number;
			desiredEnabled: boolean;
			attempts: number;
			retryAt: number;
		}
	>();
	const bootBackoff = new Map<
		string,
		{ revision: number; failures: number; retryAt: number }
	>();
	const observerBackoff = new Map<
		string,
		{ policyKey: string; failures: number; retryAt: number }
	>();
	const observerSyncBackoff = new Map<
		string,
		{ revision: number; failures: number; retryAt: number }
	>();
	const enabledObservations = new Map<
		string,
		{ revision: number; at: number; pending: boolean }
	>();

	const lazyExecutor = (account: string, mode: LedgerMode) => {
		let pending: Promise<Executor> | null = null;
		return () => {
			pending ??= deps.executor(account, mode);
			return pending;
		};
	};

	const recordRecoveryBackoff = (
		account: string,
		revision: number,
		desiredEnabled: boolean,
	) => {
		const prev = recoveryBackoff.get(account);
		const attempts =
			prev &&
			prev.revision === revision &&
			prev.desiredEnabled === desiredEnabled
				? prev.attempts + 1
				: 1;
		// Permit 3 fast scans (1s poll interval) before exponential backoff.
		const retryAt =
			attempts >= 4
				? performance.now() + Math.min(30_000, 2_000 * 2 ** (attempts - 4))
				: 0;
		recoveryBackoff.set(account, {
			revision,
			desiredEnabled,
			attempts,
			retryAt,
		});
	};

	const ledgerOp = <T>(
		op: string,
		fn: () => Promise<T>,
		context: Record<string, unknown> = {},
	): Promise<T> =>
		timedLedgerOp(op, fn, (fields) =>
			deps.emit(
				{
					...fields,
					event: EVENT_NAMES.POLY_QUOTE_SESSION_LEDGER_TIMING,
					...(deps.buildSha ? { implementation_revision: deps.buildSha } : {}),
					...context,
				},
				"maker control ledger op timing",
			),
		);

	const recoverAccountModes = async (opts: {
		account: string;
		modes: readonly LedgerMode[];
		excludeConditionIds?: ReadonlySet<string>;
		scanMap: Map<
			LedgerMode,
			{
				after?: string;
				afterHasOrderId?: boolean;
				proof?: boolean;
				needsProof?: boolean;
				complete: boolean;
			}
		>;
		stillCurrent: () => boolean;
		emitContext: Record<string, unknown>;
	}): Promise<boolean> => {
		let allComplete = true;
		for (const mode of opts.modes) {
			if (!opts.stillCurrent()) return false;
			let scan = opts.scanMap.get(mode);
			if (!scan) {
				scan = { complete: true };
				opts.scanMap.set(mode, scan);
			}
			const getExecutor = lazyExecutor(opts.account, mode);
			const timingContext = {
				billing_account_id: opts.account,
				mode,
				...opts.emitContext,
			};
			const timedLedger = {
				...deps.ledger,
				...(deps.ledger.listMakerRecoveryPage
					? {
							listMakerRecoveryPage: (
								args: Parameters<
									NonNullable<OrderLedger["listMakerRecoveryPage"]>
								>[0],
							) => {
								const listPage = deps.ledger.listMakerRecoveryPage;
								if (!listPage) return Promise.resolve([]);
								return ledgerOp(
									"maker_recovery_page",
									() => listPage(args),
									timingContext,
								);
							},
						}
					: {}),
				...(deps.ledger.recordMakerCancelAck
					? {
							recordMakerCancelAck: (
								args: Parameters<
									NonNullable<OrderLedger["recordMakerCancelAck"]>
								>[0],
							) => {
								const recordAck = deps.ledger.recordMakerCancelAck;
								if (!recordAck) return Promise.resolve();
								return ledgerOp(
									"record_maker_cancel_ack",
									() => recordAck(args),
									timingContext,
								);
							},
						}
					: {}),
				updateStatus: (args: Parameters<OrderLedger["updateStatus"]>[0]) =>
					ledgerOp(
						"update_status",
						() => deps.ledger.updateStatus(args),
						timingContext,
					),
			} as OrderLedger;
			const complete = await recoverMakerOrders({
				ledger: timedLedger,
				scan,
				billingAccountId: opts.account,
				mode,
				...(opts.excludeConditionIds
					? { excludeConditionIds: opts.excludeConditionIds }
					: {}),
				// Even if a venue request outlasts the shutdown deadline, its
				// condition must not be eligible for active adoption. An orphan
				// has no owning control, and Off already fences its revision.
				beforeCancel: async (conditionId) => {
					if (!opts.stillCurrent()) throw new Error("maker_stop_superseded");
					const row = controlsByAccount.get(opts.account);
					if (row?.desiredEnabled && deps.stateStore) {
						await deps.stateStore.clearActiveForAccount(
							{
								billingAccountId: opts.account,
								environment: deps.environment,
								algorithmId: row.algorithmId,
								controlRevision: row.revision,
							},
							conditionId,
						);
					}
				},
				cancel: async (id) => {
					if (!opts.stillCurrent()) throw new Error("maker_stop_superseded");
					const executor = await getExecutor();
					if (!opts.stillCurrent()) throw new Error("maker_stop_superseded");
					const result = await executor.cancelOrderWithOutcome(id);
					deps.emit(
						{
							event: EVENT_NAMES.POLY_MAKER_CONTROL_CANCEL,
							billing_account_id: opts.account,
							mode,
							order_id: id,
							observed_at: new Date().toISOString(),
							...opts.emitContext,
						},
						"maker cancellation answered",
					);
					return result;
				},
				read: async (id) => {
					if (!opts.stillCurrent()) throw new Error("maker_stop_superseded");
					const executor = await getExecutor();
					if (!opts.stillCurrent()) throw new Error("maker_stop_superseded");
					return executor.getOrder(id);
				},
				...(mode === "live"
					? {
							listOpenOrders: async () => {
								if (!opts.stillCurrent()) {
									throw new Error("maker_stop_superseded");
								}
								const executor = await getExecutor();
								if (!opts.stillCurrent())
									throw new Error("maker_stop_superseded");
								if (!executor.listOpenOrders) {
									throw new Error("open_orders_unavailable");
								}
								return executor.listOpenOrders();
							},
							readTrades: async (id, query) => {
								if (!opts.stillCurrent()) {
									throw new Error("maker_stop_superseded");
								}
								const executor = await getExecutor();
								if (!opts.stillCurrent())
									throw new Error("maker_stop_superseded");
								if (!executor.getOrderFillsFromTrades) {
									throw new Error("order_trades_unavailable");
								}
								return executor.getOrderFillsFromTrades(id, query);
							},
						}
					: {}),
				report: (fields) =>
					deps.emit(
						{
							event: EVENT_NAMES.POLY_MAKER_CONTROL,
							billing_account_id: opts.account,
							mode,
							observed_at: new Date().toISOString(),
							...opts.emitContext,
							...fields,
						},
						"maker recovery observation",
					),
			});
			if (!complete) allComplete = false;
		}
		return allComplete;
	};

	const acknowledgeEnabled = (row: MakerRuntimeControl) => {
		const account = row.billingAccountId;
		if (
			!active() ||
			admitted.get(account) !== row.revision ||
			!fence.allows(account, row.revision)
		)
			return;
		if ((boot || observeBoot) && stops.get(account)?.revision !== row.revision)
			return;
		let state = enabledObservations.get(account);
		if (!state || state.revision !== row.revision) {
			state = {
				revision: row.revision,
				at: Number.NEGATIVE_INFINITY,
				pending: false,
			};
			enabledObservations.set(account, state);
		}
		if (
			state.pending ||
			performance.now() - state.at < MAKER_HEARTBEAT_INTERVAL_MS
		)
			return;
		state.pending = true;
		const snapshot = state;
		void Promise.resolve(
			observe(row, {
				observedRevision: row.revision,
				stopStatus: "ENABLED",
				observedAt: new Date(),
			}),
		)
			.then(() => {
				snapshot.at = performance.now();
			})
			.catch(() =>
				deps.emit(
					{
						event: EVENT_NAMES.POLY_MAKER_CONTROL,
						billing_account_id: account,
						revision: row.revision,
						phase: "observation_failed",
					},
					"maker observation failed",
				),
			)
			.finally(() => {
				snapshot.pending = false;
			});
	};

	const started = new Map<
		string,
		{
			revision: number;
			at: number;
			observedAt: number;
			status?: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
			scans: Map<LedgerMode, { after?: string; complete: boolean }>;
		}
	>();
	let boot:
		| ((
				control: MakerRuntimeControl,
		  ) => Promise<(() => Promise<void>) | undefined>)
		| undefined;
	let observeBoot:
		| ((
				control: MakerRuntimeControl,
		  ) => Promise<MakerObserverHandle | undefined>)
		| undefined;
	let reading = false;
	let orphanSweeping = false;
	let lastOrphanSweepAt = Number.NEGATIVE_INFINITY;
	let statePruning = false;
	let lastStatePruneAt = Number.NEGATIVE_INFINITY;
	let lastFreshReadAtMs: number | null = null;
	const pruneRuntimeState = () => {
		const store = deps.stateStore;
		if (
			!store ||
			statePruning ||
			!active() ||
			performance.now() - lastStatePruneAt < RUNTIME_STATE_PRUNE_INTERVAL_MS
		) {
			return;
		}
		statePruning = true;
		lastStatePruneAt = performance.now();
		void store
			.pruneExpired(new Date())
			.then((deleted) => {
				if (deleted > 0) {
					deps.emit(
						{
							event: EVENT_NAMES.POLY_MAKER_RUNTIME_STATE_PRUNED,
							environment: deps.environment,
							deleted,
						},
						"pruned expired market-maker runtime state rows",
					);
				}
			})
			.catch(() => {})
			.finally(() => {
				statePruning = false;
			});
	};
	const graceWarnLogged = new Set<string>();
	let closed = false;
	let stopMode: QuoteSessionStopMode = "cancel_orders";
	const active = () => !closed && deps.current();

	const reconcile = () => {
		if (closed) return;
		const accounts = new Set<string>([
			...controlsByAccount.keys(),
			...stops.keys(),
			...observers.keys(),
		]);
		for (const account of accounts) {
			const row = controlsByAccount.get(account);
			const rev = fence.revision(account);
			const desiredKey = row
				? canonicalPolicyKey({
						config: row.config,
						riskStart: row.riskStart.toISOString(),
					})
				: null;
			const existingObserver = observers.get(account);
			const observerPolicyChanged =
				existingObserver !== undefined &&
				desiredKey !== existingObserver.policyKey;
			const running = stops.get(account);
			const enablingObserver = existingObserver?.enabling;
			const revisionChanged =
				running !== undefined && row !== undefined && running.revision !== rev;
			const permitted =
				active() &&
				row?.desiredEnabled &&
				rev !== undefined &&
				rev === row.revision &&
				fence.allows(account, rev);
			const nowMs = performance.now();
			const gracePermitted =
				!permitted &&
				active() &&
				Boolean(row?.desiredEnabled) &&
				rev !== undefined &&
				row !== undefined &&
				rev === row.revision &&
				(running ?? enablingObserver)?.revision === rev &&
				admitted.get(account) === rev &&
				!observerPolicyChanged &&
				lastFreshReadAtMs !== null &&
				nowMs >= lastFreshReadAtMs &&
				nowMs - lastFreshReadAtMs <= MAKER_CONTROL_STALE_TEARDOWN_MS;
			if (!permitted && !gracePermitted && admitted.has(account)) {
				admitted.delete(account);
				started.delete(account);
			}
			if (!gracePermitted) {
				graceWarnLogged.delete(account);
			}
			if (gracePermitted && !graceWarnLogged.has(account)) {
				graceWarnLogged.add(account);
				deps.emit(
					{
						event: EVENT_NAMES.POLY_MAKER_CONTROL,
						billing_account_id: account,
						revision: rev,
						phase: "control_read_grace",
						stale_ms: Math.round(nowMs - (lastFreshReadAtMs ?? nowMs)),
					},
					"maker control read stale within active session grace",
				);
			}
			const enabled =
				(permitted || gracePermitted) && admitted.get(account) === rev;
			// Warm enable may have started market A while still awaiting B.
			// Revoke its generation immediately, keeping both operations in the drain.
			if (
				existingObserver &&
				enablingObserver &&
				!enablingObserver.interrupted &&
				(!enabled || enablingObserver.revision !== rev || observerPolicyChanged)
			) {
				enablingObserver.interrupted = existingObserver.handle.disable(
					"cancel_orders",
					row?.revision,
				);
				trackTransition(enablingObserver.interrupted);
			}
			if (
				(!enabled || revisionChanged || observerPolicyChanged) &&
				running &&
				!busy.has(account)
			) {
				stops.delete(account);
				busy.add(account);
				const targetRevision = row?.revision;
				const observerAtStop = existingObserver;
				const disabling = running
					.stop(closed ? stopMode : "cancel_orders", targetRevision)
					.then(() => {
						if (observerAtStop && observers.get(account) === observerAtStop) {
							if (targetRevision !== undefined) {
								observerAtStop.revision = targetRevision;
							}
							observerAtStop.executionSynced = true;
						}
					})
					.catch(() => {
						transitionFailed = true;
						deps.emit(
							{
								event: EVENT_NAMES.POLY_MAKER_CONTROL,
								billing_account_id: account,
								phase: "lane_stop_failed",
							},
							"maker lane stop failed",
						);
					})
					.finally(() => {
						busy.delete(account);
						reconcile();
					});
				trackTransition(disabling);
			}
			if (
				observeBoot &&
				existingObserver &&
				(!active() || observerPolicyChanged) &&
				!stops.has(account) &&
				!busy.has(account) &&
				!observerBusy.has(account)
			) {
				observers.delete(account);
				latestSlates.delete(account);
				persistedSlates.delete(account);
				observerBusy.add(account);
				const removing = existingObserver.handle
					.stop(closed ? stopMode : "cancel_orders")
					.catch(() => {
						transitionFailed = true;
						deps.emit(
							{
								event: EVENT_NAMES.POLY_MAKER_CONTROL,
								billing_account_id: account,
								phase: "lane_stop_failed",
							},
							"maker observer stop failed",
						);
					})
					.finally(() => {
						observerBusy.delete(account);
						reconcile();
					});
				trackTransition(removing);
				continue;
			}
			if (
				observeBoot &&
				active() &&
				row &&
				!row.handoverUnconfirmed &&
				desiredKey &&
				!observers.has(account) &&
				!observerBusy.has(account) &&
				!busy.has(account)
			) {
				const backoff = observerBackoff.get(account);
				if (
					backoff &&
					backoff.policyKey === desiredKey &&
					performance.now() < backoff.retryAt
				) {
					continue;
				}
				observerBusy.add(account);
				const booting = observeBoot(row)
					.then(async (handle) => {
						if (!handle) {
							const failures =
								backoff?.policyKey === desiredKey ? backoff.failures + 1 : 1;
							const delayMs = Math.min(
								BOOT_BACKOFF_MAX_MS,
								2_000 * 2 ** (failures - 1),
							);
							observerBackoff.set(account, {
								policyKey: desiredKey,
								failures,
								retryAt: performance.now() + delayMs,
							});
							return;
						}
						observerBackoff.delete(account);
						const currentRow = controlsByAccount.get(account);
						const currentKey = currentRow
							? canonicalPolicyKey({
									config: currentRow.config,
									riskStart: currentRow.riskStart.toISOString(),
								})
							: null;
						if (!active() || currentKey !== desiredKey) {
							await handle.stop(closed ? stopMode : "cancel_orders");
						} else {
							observers.set(account, {
								policyKey: desiredKey,
								revision: row.revision,
								executionSynced: !row.desiredEnabled,
								handle,
							});
						}
					})
					.catch(() => {
						if (closed) transitionFailed = true;
						const failures =
							backoff?.policyKey === desiredKey ? backoff.failures + 1 : 1;
						const delayMs = Math.min(
							BOOT_BACKOFF_MAX_MS,
							2_000 * 2 ** (failures - 1),
						);
						observerBackoff.set(account, {
							policyKey: desiredKey,
							failures,
							retryAt: performance.now() + delayMs,
						});
					})
					.finally(() => {
						observerBusy.delete(account);
						reconcile();
					});
				trackTransition(booting);
				continue;
			}
			if (
				observeBoot &&
				active() &&
				row &&
				!row.desiredEnabled &&
				existingObserver &&
				!observerPolicyChanged &&
				!running &&
				!busy.has(account) &&
				!observerBusy.has(account) &&
				(!existingObserver.executionSynced ||
					row.revision !== existingObserver.revision)
			) {
				const syncBackoff = observerSyncBackoff.get(account);
				if (
					syncBackoff &&
					syncBackoff.revision === row.revision &&
					performance.now() < syncBackoff.retryAt
				) {
					continue;
				}
				const observerAtSync = existingObserver;
				const syncRevision = row.revision;
				let synced = false;
				busy.add(account);
				const syncing = observerAtSync.handle
					.disable("cancel_orders", syncRevision)
					.then(() => {
						observerSyncBackoff.delete(account);
						if (observers.get(account) === observerAtSync) {
							observerAtSync.revision = syncRevision;
							observerAtSync.executionSynced = true;
						}
						synced = true;
					})
					.catch(() => {
						if (closed) transitionFailed = true;
						const failures =
							syncBackoff?.revision === syncRevision
								? syncBackoff.failures + 1
								: 1;
						const delayMs = Math.min(
							BOOT_BACKOFF_MAX_MS,
							2_000 * 2 ** (failures - 1),
						);
						observerSyncBackoff.set(account, {
							revision: syncRevision,
							failures,
							retryAt: performance.now() + delayMs,
						});
						deps.emit(
							{
								event: EVENT_NAMES.POLY_MAKER_CONTROL,
								billing_account_id: account,
								phase: "lane_stop_failed",
							},
							"maker observer disable sync failed",
						);
					})
					.finally(() => {
						busy.delete(account);
						if (synced && !closed) reconcile();
					});
				trackTransition(syncing);
				continue;
			}
			if (
				enabled &&
				!running &&
				!busy.has(account) &&
				row &&
				(observeBoot
					? existingObserver !== undefined &&
						!observerBusy.has(account) &&
						desiredKey === existingObserver.policyKey
					: boot !== undefined)
			) {
				const backoff = bootBackoff.get(account);
				if (
					backoff &&
					backoff.revision === row.revision &&
					performance.now() < backoff.retryAt
				)
					continue;
				busy.add(account);
				const observerAtEnable = existingObserver;
				const attempt: { revision: number; interrupted?: Promise<void> } = {
					revision: row.revision,
				};
				if (observerAtEnable) observerAtEnable.enabling = attempt;
				const startExecution = observeBoot
					? existingObserver
						? existingObserver.handle
								.enable(row.revision)
								.then(
									() => (mode?: QuoteSessionStopMode, nextRevision?: number) =>
										existingObserver.handle.disable(mode, nextRevision),
								)
						: Promise.resolve(undefined)
					: boot
						? boot(row)
						: Promise.resolve(undefined);
				const enabling = startExecution
					.then(async (handle) => {
						if (attempt.interrupted) return;
						if (!handle) {
							const failures =
								backoff?.revision === row.revision ? backoff.failures + 1 : 1;
							const delayMs = Math.min(
								BOOT_BACKOFF_MAX_MS,
								2_000 * 2 ** (failures - 1),
							);
							bootBackoff.set(account, {
								revision: row.revision,
								failures,
								retryAt: performance.now() + delayMs,
							});
							return;
						}
						bootBackoff.delete(account);
						if (
							!active() ||
							!fence.allows(account, row.revision) ||
							controlsByAccount.get(account)?.revision !== row.revision
						) {
							const nextRevision = controlsByAccount.get(account)?.revision;
							await handle(closed ? stopMode : "cancel_orders", nextRevision);
							if (
								observerAtEnable &&
								observers.get(account) === observerAtEnable &&
								nextRevision !== undefined
							) {
								observerAtEnable.revision = nextRevision;
								observerAtEnable.executionSynced = true;
							}
						} else {
							if (
								observerAtEnable &&
								observers.get(account) === observerAtEnable
							) {
								observerAtEnable.revision = row.revision;
								observerAtEnable.executionSynced = true;
							}
							stops.set(account, { revision: row.revision, stop: handle });
							acknowledgeEnabled(row);
						}
					})
					.catch(() => {
						if (closed) transitionFailed = true;
						const failures =
							backoff?.revision === row.revision ? backoff.failures + 1 : 1;
						const delayMs = Math.min(
							BOOT_BACKOFF_MAX_MS,
							2_000 * 2 ** (failures - 1),
						);
						bootBackoff.set(account, {
							revision: row.revision,
							failures,
							retryAt: performance.now() + delayMs,
						});
					})
					.finally(async () => {
						if (attempt.interrupted)
							await Promise.allSettled([attempt.interrupted]);
						if (observerAtEnable) delete observerAtEnable.enabling;
						busy.delete(account);
						if (!closed && !bootBackoff.has(account)) reconcile();
					});
				trackTransition(enabling);
			}
		}
	};

	const sweepOrphans = () => {
		const listUnresolved = deps.ledger.listUnresolvedMakerAccounts;
		if (
			orphanSweeping ||
			!active() ||
			!listUnresolved ||
			performance.now() - lastOrphanSweepAt < ORPHAN_SWEEP_INTERVAL_MS
		)
			return;
		orphanSweeping = true;
		lastOrphanSweepAt = performance.now();
		void ledgerOp("unresolved_maker_accounts", () => listUnresolved())
			.then(async (accounts) => {
				for (const item of accounts) {
					if (!active()) break;
					const control = controlsByAccount.get(item.billingAccountId);
					if (control) continue;
					const key = `${item.billingAccountId}:${item.mode}`;
					if (orphanRecovering.has(key)) continue;
					orphanRecovering.add(key);
					const scanMap = new Map<
						LedgerMode,
						{ after?: string; complete: boolean }
					>();
					const recovery = recoverAccountModes({
						account: item.billingAccountId,
						modes: [item.mode],
						scanMap,
						stillCurrent: () =>
							active() && !controlsByAccount.has(item.billingAccountId),
						emitContext: { phase: "orphan_recovery" },
					})
						.catch(() => {
							deps.emit(
								{
									event: EVENT_NAMES.POLY_MAKER_CONTROL,
									billing_account_id: item.billingAccountId,
									mode: item.mode,
									phase: "orphan_recovery_failed",
								},
								"maker orphan recovery failed",
							);
						})
						.finally(() => orphanRecovering.delete(key));
					trackTransition(recovery);
				}
			})
			.catch(() => {})
			.finally(() => {
				orphanSweeping = false;
			});
	};

	const poll = () => {
		reconcile();
		if (reading || !active()) return;
		reading = true;
		const readStarted = performance.now();
		void deps.store
			.listMakerControls(deps.environment)
			.then((rows) => {
				if (
					!active() ||
					performance.now() - readStarted > MAKER_CONTROL_READ_TIMEOUT_MS
				)
					return;
				lastFreshReadAtMs = readStarted;
				graceWarnLogged.clear();
				controlsByAccount.clear();
				fence.clear();
				for (const row of rows) {
					if (row.environment !== deps.environment) continue;
					controlsByAccount.set(row.billingAccountId, row);
					fence.update(row.billingAccountId, {
						enabled: row.desiredEnabled && !row.handoverUnconfirmed,
						revision: row.revision,
						readAt: readStarted,
					});
				}
				reconcile();
				sweepOrphans();
				pruneRuntimeState();
				for (const row of rows) {
					if (row.environment !== deps.environment) continue;
					const account = row.billingAccountId;
					if (
						row.desiredEnabled &&
						!row.handoverUnconfirmed &&
						admitted.get(account) === row.revision
					) {
						acknowledgeEnabled(row);
						continue;
					}
					admitted.delete(account);
					let state = started.get(account);
					if (!state || state.revision !== row.revision) {
						state = {
							revision: row.revision,
							at:
								performance.now() -
								Math.max(0, Date.now() - row.updatedAt.getTime()),
							observedAt: 0,
							scans: new Map(),
						};
						started.set(account, state);
					}
					if (
						state.status === "STOPPED" &&
						!busy.has(account) &&
						!stops.has(account) &&
						(inflight.get(account) ?? 0) === 0
					) {
						continue;
					}
					if (recovering.has(account)) {
						const snapshot = state;
						if (
							recovering.get(account) !== row.revision &&
							!row.desiredEnabled &&
							!acknowledging.has(account) &&
							(snapshot.observedAt === 0 ||
								performance.now() - snapshot.observedAt >=
									MAKER_HEARTBEAT_INTERVAL_MS)
						) {
							acknowledging.add(account);
							const status =
								performance.now() - snapshot.at >= 60_000
									? "UNCONFIRMED"
									: "STOPPING";
							void observe(row, {
								observedRevision: row.revision,
								stopStatus: status,
								observedAt: new Date(),
							})
								.then(() => {
									snapshot.observedAt = performance.now();
									snapshot.status = status;
								})
								.catch(() =>
									deps.emit(
										{
											event: EVENT_NAMES.POLY_MAKER_CONTROL,
											billing_account_id: account,
											revision: row.revision,
											phase: "recovery_failed",
										},
										"maker recovery failed",
									),
								)
								.finally(() => acknowledging.delete(account));
						}
						continue;
					}
					if (acknowledging.has(account)) continue;
					const existingBackoff = recoveryBackoff.get(account);
					if (
						existingBackoff &&
						existingBackoff.revision === row.revision &&
						existingBackoff.desiredEnabled === row.desiredEnabled &&
						performance.now() < existingBackoff.retryAt
					) {
						continue;
					}
					recovering.set(account, row.revision);
					const snapshot = state;
					const recovery = (async () => {
						const stillCurrent = () =>
							active() &&
							(row.desiredEnabled && !row.handoverUnconfirmed
								? fence.allows(account, row.revision)
								: fence.isOff(account, row.revision));
						if (!row.desiredEnabled && snapshot.observedAt === 0) {
							await observe(row, {
								observedRevision: row.revision,
								stopStatus:
									performance.now() - snapshot.at >= 60_000
										? "UNCONFIRMED"
										: "STOPPING",
								observedAt: new Date(),
							});
							snapshot.observedAt = performance.now();
							snapshot.status =
								performance.now() - snapshot.at >= 60_000
									? "UNCONFIRMED"
									: "STOPPING";
						}
						if (!stillCurrent()) return;
						const quietAtStart =
							!busy.has(account) &&
							!stops.has(account) &&
							(inflight.get(account) ?? 0) === 0;
						if (!quietAtStart) snapshot.scans.clear();
						const warmEligible =
							!row.handoverUnconfirmed &&
							row.desiredEnabled &&
							row.priorObservedRevision === row.revision &&
							row.priorStopStatus === "ENABLED" &&
							Boolean(
								deps.stateStore && deps.plannerDigest && deps.deriveConfigHash,
							);
						const resolvedVenue = deps.resolveVenue
							? warmEligible
								? await deps.resolveVenue(account)
								: await deps.resolveVenue(account).catch(() => null)
							: null;
						if (warmEligible && deps.resolveVenue && resolvedVenue === null) {
							throw new Error("warm_venue_unresolved");
						}
						let excludeConditionIds: ReadonlySet<string> | undefined;
						if (
							warmEligible &&
							resolvedVenue !== null &&
							deps.stateStore &&
							deps.plannerDigest &&
							deps.deriveConfigHash
						) {
							const configHash = deps.deriveConfigHash(row, resolvedVenue);
							if (configHash) {
								const activeIds = await deps.stateStore.listActiveForRecovery({
									billingAccountId: account,
									environment: deps.environment,
									algorithmId: row.algorithmId,
									controlRevision: row.revision,
									configHash,
									plannerDigest: deps.plannerDigest,
								});
								if (activeIds.length > 0) {
									excludeConditionIds = new Set(activeIds);
								}
							}
						}
						if (!stillCurrent()) return;
						const modes: readonly LedgerMode[] = row.desiredEnabled
							? resolvedVenue
								? [resolvedVenue]
								: ["live", "paper"]
							: ["live", "paper"];
						const complete = await recoverAccountModes({
							account,
							modes,
							scanMap: snapshot.scans,
							stillCurrent,
							emitContext: { revision: row.revision },
							...(excludeConditionIds ? { excludeConditionIds } : {}),
						});
						if (!stillCurrent()) return;
						if (
							!quietAtStart ||
							busy.has(account) ||
							stops.has(account) ||
							(inflight.get(account) ?? 0) !== 0
						)
							snapshot.scans.clear();
						const confirmed =
							quietAtStart &&
							complete &&
							!busy.has(account) &&
							!stops.has(account) &&
							(inflight.get(account) ?? 0) === 0;
						if (row.handoverUnconfirmed && row.desiredEnabled) {
							if (
								confirmed &&
								(await deps.store.repairHandover?.(row, row.revision))
							) {
								// Re-read the assignment after the fenced repair. Never
								// grant dispatch using a quarantined snapshot.
								recoveryBackoff.delete(account);
								started.delete(account);
								return;
							}
							// Clean up identified owned orders, but never re-enable or
							// adopt when an earlier sticky risk write may be missing.
							recordRecoveryBackoff(account, row.revision, true);
							await observe(row, {
								observedRevision: row.revision,
								stopStatus: "UNCONFIRMED",
								observedAt: new Date(),
							});
							deps.emit(
								{
									event: EVENT_NAMES.POLY_MAKER_CONTROL,
									phase: "handover_unconfirmed",
									billing_account_id: account,
									revision: row.revision,
								},
								"maker admission blocked pending durable state repair",
							);
							return;
						}
						if (row.desiredEnabled) {
							if (confirmed) {
								recoveryBackoff.delete(account);
								admitted.set(account, row.revision);
								acknowledgeEnabled(row);
								started.delete(account);
								reconcile();
							} else {
								recordRecoveryBackoff(account, row.revision, true);
							}
							return;
						}
						if (confirmed) {
							recoveryBackoff.delete(account);
						} else {
							recordRecoveryBackoff(account, row.revision, false);
						}
						if (confirmed && snapshot.status !== "STOPPED") {
							deps.emit(
								{
									event: EVENT_NAMES.POLY_MAKER_CONTROL,
									billing_account_id: account,
									revision: row.revision,
									phase: "confirmed",
									observed_at: new Date().toISOString(),
									elapsed_ms: performance.now() - snapshot.at,
								},
								"maker stop confirmed",
							);
							await observe(row, {
								observedRevision: row.revision,
								stopStatus: "STOPPED",
								observedAt: new Date(),
							});
							snapshot.observedAt = performance.now();
							snapshot.status = "STOPPED";
						} else if (
							!confirmed &&
							(snapshot.status === "STOPPED" ||
								performance.now() - snapshot.observedAt >=
									MAKER_HEARTBEAT_INTERVAL_MS ||
								snapshot.observedAt === 0)
						) {
							await observe(row, {
								observedRevision: row.revision,
								stopStatus: confirmed
									? "STOPPED"
									: performance.now() - snapshot.at >= 60_000
										? "UNCONFIRMED"
										: "STOPPING",
								observedAt: new Date(),
							});
							snapshot.observedAt = performance.now();
							snapshot.status =
								performance.now() - snapshot.at >= 60_000
									? "UNCONFIRMED"
									: "STOPPING";
						}
					})()
						.catch(() => {
							recordRecoveryBackoff(account, row.revision, row.desiredEnabled);
							deps.emit(
								{
									event: EVENT_NAMES.POLY_MAKER_CONTROL,
									billing_account_id: account,
									revision: row.revision,
									phase: "recovery_failed",
								},
								"maker recovery failed",
							);
						})
						.finally(() => recovering.delete(account));
					trackTransition(recovery);
				}
			})
			.catch((error: unknown) => {
				deps.emit(
					{
						event: EVENT_NAMES.POLY_MAKER_CONTROL,
						phase: "read_failed",
						elapsed_ms: Math.round(performance.now() - readStarted),
						error_class: readFailureClass(error),
					},
					"maker control read failed",
				);
			})
			.finally(() => {
				reading = false;
			});
	};
	poll();
	const timer = setInterval(poll, 1_000);
	return {
		capture(account: string): (() => boolean) | null {
			const rev = fence.revision(account);
			if (
				rev === undefined ||
				!active() ||
				admitted.get(account) !== rev ||
				!fence.allows(account, rev)
			)
				return null;
			return () =>
				active() && admitted.get(account) === rev && fence.allows(account, rev);
		},
		setBoot(fn: typeof boot) {
			boot = fn;
			reconcile();
		},
		setObserver(fn: typeof observeBoot) {
			observeBoot = fn;
			reconcile();
		},
		reportSlate(
			account: string,
			algorithmId: string,
			snapshot: MarketMakerSlateSnapshot,
		) {
			if (!active()) return;
			latestSlates.set(account, { algorithmId, snapshot });
			flushSlate(account);
		},
		async place(
			account: string,
			executor: Executor,
			intent: OrderIntent,
			dispatchFence?: () => boolean,
		) {
			const rev = fence.revision(account);
			inflight.set(account, (inflight.get(account) ?? 0) + 1);
			try {
				return await executor.placeIntent(intent, () => {
					const allowed =
						active() &&
						rev !== undefined &&
						admitted.get(account) === rev &&
						fence.allows(account, rev) &&
						(dispatchFence?.() ?? true);
					if (allowed)
						deps.emit(
							{
								event: EVENT_NAMES.POLY_MAKER_CONTROL_DISPATCH,
								billing_account_id: account,
								revision: rev,
								observed_at: new Date().toISOString(),
							},
							"maker dispatch admitted",
						);
					return allowed;
				});
			} finally {
				inflight.set(account, (inflight.get(account) ?? 1) - 1);
			}
		},
		async stop(mode: QuoteSessionStopMode = "cancel_orders") {
			stopMode = mode;
			closed = true;
			clearInterval(timer);
			fence.clear();
			const operations = [...transitions];
			if (mode !== "handover" || !observeBoot) {
				for (const entry of stops.values())
					operations.push(Promise.resolve().then(() => entry.stop(mode)));
			}
			stops.clear();
			graceWarnLogged.clear();
			for (const entry of observers.values()) {
				operations.push(Promise.resolve().then(() => entry.handle.stop(mode)));
			}
			observers.clear();
			const results = await Promise.allSettled(operations);
			const failure = results.find((result) => result.status === "rejected");
			if (failure) throw failure.reason;
			if (transitionFailed) throw new Error("maker_transition_unconfirmed");
		},
	};
}
