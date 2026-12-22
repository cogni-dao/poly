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
	type LedgerRow,
	type OrderLedger,
	type RetainedOrders,
	timedLedgerOp,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";
import type { MarketMakerSlateSnapshot } from "./lane/slate";
import { createMakerControlFence } from "./maker-control";
import { MAKER_CONTROL_READ_TIMEOUT_MS } from "./maker-control-store";
import { recoverMakerOrders, recoveryErrorCode } from "./maker-stop-recovery";
import { MARKET_MAKER_PLANNER_DIGEST } from "./planner-digest";

export type MakerRuntimeControl = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	priorEnabled?: boolean;
	desiredEnabled: boolean;
	revision: number;
	/** bug.5306: the revision of the last enable; null or absent reads as `revision`. */
	enabledRevision?: number | null;
	config: unknown;
	riskStart: Date;
	updatedAt: Date;
};

/**
 * bug.5306: an observer serves one run of On. A revision change while the account
 * stayed On (no Off and On since the observer booted or last enabled) retires it, so
 * its replacement boots with a restore read. Durable facts only, so the test holds
 * across the stop's re-entry, a suspension and an in-flight enable.
 */
function observerRetired(
	observer: { executedRevision: number },
	row: MakerRuntimeControl | undefined,
): boolean {
	return (
		row?.desiredEnabled === true &&
		row.revision > observer.executedRevision &&
		(row.enabledRevision ?? row.revision) <= observer.executedRevision
	);
}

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

function readFailureConnection(error: unknown): string | undefined {
	const connection =
		typeof error === "object" && error !== null && "connection" in error
			? error.connection
			: undefined;
	return connection === "leader" || connection === "read"
		? connection
		: undefined;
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
	enable(): Promise<void>;
	disable(): Promise<void>;
	/**
	 * bug.5280: undo a failed enable. Unlike disable() it never spends a record
	 * the lane restored; absent, a failed enable falls back to disable().
	 */
	abortEnable?(): Promise<void>;
	/** bug.5268: stop for a stale control read; active records stay unspent. */
	suspend?(): Promise<void>;
	stop(mode?: "handover"): Promise<void>;
	recovery?: {
		revision: number;
		venue: LedgerMode;
		markets: () => ReadonlyMap<string, RetainedOrders>;
	};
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
	pruneExpired?(active: () => boolean): Promise<number>;
	emit(fields: Record<string, unknown>, message: string): void;
	store: {
		listMakerControls(environment: string): Promise<MakerRuntimeControl[]>;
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
				/** task.1791071152: the planner digest of the code this leader runs. */
				plannerDigest: string;
				stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
				observedAt: Date;
			},
		): Promise<void>;
		/**
		 * task.1791071193: every due enabled lane's observation in one statement. When
		 * absent the runtime writes each lane's heartbeat on its own.
		 */
		setObservations?(
			items: readonly {
				key: {
					billingAccountId: string;
					environment: string;
					algorithmId: string;
				};
				observation: {
					observedRevision: number;
					leaderEpoch: number;
					buildSha: string;
					plannerDigest: string;
					stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
					observedAt: Date;
				};
			}[],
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
	readVenue?: (account: string) => Promise<{
		orders: readonly {
			conditionId: string;
			orderId: string;
			tokenId: string;
			side: string;
			price: string;
			originalSize: string;
			matchedSize: string;
		}[];
	}>;
	resolveVenue?: (account: string) => Promise<LedgerMode | null>;
	checkControls?: (
		controls: MakerRuntimeControl[],
	) => Promise<MakerRuntimeControl[]>;
	executor(account: string, venue: LedgerMode): Promise<Executor>;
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
	// A lease switch can lose the boot log. Echo the actual successful
	// receipt with subsequent slate events without rerunning maintenance.
	let lastExpiry: { completed_at: string; count: number } | undefined;
	const slateInFlight = new Set<string>();
	const slateKey = (account: string, digest: string) => {
		const blocker = reenableBlocker.get(account);
		return blocker ? `${digest}|${JSON.stringify(blocker)}` : digest;
	};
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
		const blocker = reenableBlocker.get(account);
		const attemptDigest = slateKey(account, latest.snapshot.digest);
		if (
			persisted &&
			persisted.revision === observedRev &&
			persisted.digest === attemptDigest
		) {
			return;
		}
		slateInFlight.add(account);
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
						...(latest.snapshot.selectorVersion
							? { selectorVersion: latest.snapshot.selectorVersion }
							: {}),
						...(latest.snapshot.restore
							? { restore: latest.snapshot.restore }
							: {}),
						...(blocker ? { reenableBlocked: blocker } : {}),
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
						...(lastExpiry
							? {
									last_expiry: lastExpiry,
									build_sha: deps.buildSha,
									leader_epoch: deps.leaderEpoch,
								}
							: {}),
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
					(slateKey(account, nextLatest.snapshot.digest) !==
						nextPersisted?.digest ||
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
							plannerDigest: MARKET_MAKER_PLANNER_DIGEST,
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
		{ revision: number; stop: (reason?: "stale") => Promise<void> }
	>();
	const observers = new Map<
		string,
		{ policyKey: string; handle: MakerObserverHandle; executedRevision: number }
	>();
	const busy = new Set<string>();
	const observerBusy = new Set<string>();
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
		retain?: ((row: LedgerRow) => boolean) | undefined;
		withdraw?: readonly LedgerRow[];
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
				...(deps.ledger.recordMakerRecovery
					? {
							recordMakerRecovery: (
								args: Parameters<
									NonNullable<OrderLedger["recordMakerRecovery"]>
								>[0],
							) => {
								const recordBlock = deps.ledger.recordMakerRecovery;
								if (!recordBlock) return Promise.resolve();
								return ledgerOp(
									"record_maker_recovery",
									() => recordBlock(args),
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
				...(opts.retain ? { retain: opts.retain } : {}),
				...(opts.withdraw ? { withdraw: opts.withdraw } : {}),
				scan,
				billingAccountId: opts.account,
				mode,
				cancel: async (id) => {
					if (!opts.stillCurrent()) throw new Error("maker_stop_superseded");
					const executor = await getExecutor();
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
					return executor.getOrder(id);
				},
				...(mode === "live"
					? {
							listOpenOrders: async () => {
								if (!opts.stillCurrent()) {
									throw new Error("maker_stop_superseded");
								}
								// Prefer the strict all-signer read; it throws instead of
								// degrading to an empty list.
								if (deps.readVenue) {
									const venue = await deps.readVenue(opts.account);
									return venue.orders.map((o) => ({ orderId: o.orderId }));
								}
								const executor = await getExecutor();
								if (!executor.listOpenOrders) {
									throw new Error("open_orders_unavailable");
								}
								return executor.listOpenOrders();
							},
							...(deps.readVenue ? { strictOpenOrders: true } : {}),
							readTrades: async (id, query) => {
								if (!opts.stillCurrent()) {
									throw new Error("maker_stop_superseded");
								}
								const executor = await getExecutor();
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

	/** Enabled lanes whose heartbeat is due; one `setObservations` statement writes them all. */
	const dueHeartbeats = new Map<
		string,
		{
			row: MakerRuntimeControl;
			state: { revision: number; at: number; pending: boolean };
		}
	>();
	/** Heartbeat writes not yet settled, by start time (monotonic ms). */
	const heartbeatWrites = new Set<{ at: number }>();
	const flushHeartbeats = () => {
		if (dueHeartbeats.size === 0) return;
		const batch = [...dueHeartbeats.values()];
		dueHeartbeats.clear();
		const buildSha = deps.buildSha;
		const write = deps.store.setObservations;
		const current = batch.filter(
			({ row }) =>
				active() &&
				admitted.get(row.billingAccountId) === row.revision &&
				controlsByAccount.get(row.billingAccountId)?.revision ===
					row.revision &&
				fence.allows(row.billingAccountId, row.revision),
		);
		for (const entry of batch) {
			if (!current.includes(entry)) entry.state.pending = false;
		}
		if (current.length === 0) return;
		if (!write || !buildSha) {
			for (const entry of current) entry.state.pending = false;
			return;
		}
		const observedAt = new Date();
		const inFlight = { at: performance.now() };
		heartbeatWrites.add(inFlight);
		// `Promise.resolve().then` so a synchronous throw from the store clears `pending` too.
		void Promise.resolve()
			.then(() =>
				write.call(
					deps.store,
					current.map(({ row }) => ({
						key: {
							billingAccountId: row.billingAccountId,
							environment: row.environment,
							algorithmId: row.algorithmId,
						},
						observation: {
							observedRevision: row.revision,
							stopStatus: "ENABLED" as const,
							observedAt,
							leaderEpoch: deps.leaderEpoch,
							buildSha,
							plannerDigest: MARKET_MAKER_PLANNER_DIGEST,
						},
					})),
				),
			)
			.then(() => {
				for (const { row, state } of current) {
					state.at = performance.now();
					observedRevisionByAccount.set(row.billingAccountId, row.revision);
					flushSlate(row.billingAccountId);
				}
			})
			.catch(() => {
				for (const { row } of current)
					deps.emit(
						{
							event: EVENT_NAMES.POLY_MAKER_CONTROL,
							billing_account_id: row.billingAccountId,
							revision: row.revision,
							phase: "observation_failed",
						},
						"maker observation failed",
					);
			})
			.finally(() => {
				heartbeatWrites.delete(inFlight);
				for (const { state } of current) state.pending = false;
			});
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
		if (deps.store.setObservations && deps.buildSha) {
			// One statement for every lane due this tick; flushed at the top of the next poll.
			dueHeartbeats.set(account, { row, state: snapshot });
			return;
		}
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
			bootAt: number;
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
	let lastFreshReadAtMs: number | null = null;
	const graceWarnLogged = new Set<string>();
	// bug.5268: when the stale-read grace ended for a running lane, for the re-enable line.
	const staleTeardownAtMs = new Map<string, number>();
	// bug.5268: why a torn-down lane is not back yet. The last account sweep's
	// verdict and the last line written, so the line fires on a change only.
	type SweepVerdict = {
		venueUnread: boolean;
		unknownOrder: boolean;
		unstable: boolean;
		notQuiet: boolean;
		incomplete: boolean;
	};
	const lastSweepVerdict = new Map<
		string,
		{ revision: number; verdict: SweepVerdict }
	>();
	const reenableBlockedSig = new Map<string, { sig: string; at: number }>();
	/** What the account read shows next to the slate while a torn-down lane is held back. */
	const reenableBlocker = new Map<string, Record<string, unknown>>();
	let closed = false;
	const active = () => !closed && deps.current();

	const clearReenableBlocker = (account: string) => {
		lastSweepVerdict.delete(account);
		reenableBlockedSig.delete(account);
		if (reenableBlocker.delete(account)) flushSlate(account);
	};

	const endTeardown = (account: string) => {
		staleTeardownAtMs.delete(account);
		clearReenableBlocker(account);
	};

	const reportReenableBlocked = (
		account: string,
		revision: number,
		desiredEnabled: boolean,
	) => {
		const tornDownAt = staleTeardownAtMs.get(account);
		// A lane held back after a stale teardown, or by an enable that failed or
		// was aborted (a boot wait for this revision): both name what holds it.
		const failedEnable = bootBackoff.get(account)?.revision === revision;
		// bug.5307: an enable that cannot start because an older lane's stop or
		// start still holds `busy`. An Off row held by `busy` is not a blocked enable.
		const busyHeld = desiredEnabled && busy.has(account);
		if (tornDownAt === undefined && !failedEnable && !busyHeld) {
			clearReenableBlocker(account);
			return;
		}
		if (stops.has(account)) return;
		const nowMs = performance.now();
		// Every figure is for this revision only: an edit during the teardown
		// starts them again.
		const sweepBackoff = recoveryBackoff.get(account);
		const bootWait = bootBackoff.get(account);
		const sweepBackoffNow =
			sweepBackoff?.revision === revision ? sweepBackoff : undefined;
		const bootWaitNow = bootWait?.revision === revision ? bootWait : undefined;
		const verdict = lastSweepVerdict.get(account);
		const retryAt = Math.max(
			sweepBackoffNow?.retryAt ?? 0,
			bootWaitNow?.retryAt ?? 0,
		);
		const fields = {
			admitted: admitted.get(account) === revision,
			observerReady: observers.has(account) && !observerBusy.has(account),
			busy: busy.has(account),
			inflight: inflight.get(account) ?? 0,
			sweeping: recovering.has(account),
			sweepAttempts: sweepBackoffNow?.attempts ?? 0,
			bootFailures: bootWaitNow?.failures ?? 0,
			retryInMs: Math.max(0, Math.round(retryAt - nowMs)),
			sweep: verdict?.revision === revision ? verdict.verdict : null,
		};
		// How long the oldest heartbeat write has been unsettled: it has no
		// deadline, so a write that never settles keeps its lanes' stamp frozen.
		let oldestWrite: number | null = null;
		for (const w of heartbeatWrites)
			oldestWrite = Math.min(oldestWrite ?? w.at, w.at);
		const writePendingMs =
			oldestWrite === null ? null : Math.round(nowMs - oldestWrite);
		// A change writes at once; an unchanged blocker repeats every minute.
		const {
			sweeping: _s,
			sweepAttempts: _a,
			retryInMs: _r,
			...stable
		} = { ...fields, writePending: writePendingMs !== null };
		const signature = JSON.stringify(stable);
		const last = reenableBlockedSig.get(account);
		if (last?.sig === signature && nowMs - last.at < 60_000) return;
		reenableBlockedSig.set(account, { sig: signature, at: nowMs });
		const wallNow = Date.now();
		reenableBlocker.set(account, {
			tornDownAt:
				tornDownAt === undefined
					? null
					: new Date(wallNow - (nowMs - tornDownAt)).toISOString(),
			checkedAt: new Date(wallNow).toISOString(),
			...fields,
			writePendingMs,
		});
		flushSlate(account);
		deps.emit(
			{
				event: EVENT_NAMES.POLY_MAKER_CONTROL,
				billing_account_id: account,
				revision,
				phase: "lane_reenable_blocked",
				since_teardown_ms:
					tornDownAt === undefined ? null : Math.round(nowMs - tornDownAt),
				...fields,
				write_pending_ms: writePendingMs,
			},
			"maker lane not re-enabled after a stale control read, a failed enable or a lane stop that holds it",
		);
	};

	const reconcile = () => {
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
				(desiredKey !== existingObserver.policyKey ||
					observerRetired(existingObserver, row));
			const running = stops.get(account);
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
				running !== undefined &&
				Boolean(row?.desiredEnabled) &&
				rev !== undefined &&
				row !== undefined &&
				rev === row.revision &&
				running.revision === rev &&
				admitted.get(account) === rev &&
				!observerPolicyChanged &&
				lastFreshReadAtMs !== null &&
				nowMs >= lastFreshReadAtMs &&
				nowMs - lastFreshReadAtMs <= MAKER_CONTROL_STALE_TEARDOWN_MS;
			if (!permitted && !gracePermitted && admitted.has(account)) {
				if (
					active() &&
					running !== undefined &&
					row?.desiredEnabled &&
					rev !== undefined &&
					rev === row.revision &&
					running.revision === rev &&
					lastFreshReadAtMs !== null &&
					nowMs - lastFreshReadAtMs > MAKER_CONTROL_STALE_TEARDOWN_MS
				) {
					staleTeardownAtMs.set(account, nowMs);
					deps.emit(
						{
							event: EVENT_NAMES.POLY_MAKER_CONTROL,
							billing_account_id: account,
							revision: rev,
							phase: "control_stale_teardown",
							stale_ms: Math.round(nowMs - lastFreshReadAtMs),
						},
						"maker control read stale past grace: lane stopped",
					);
				}
				admitted.delete(account);
				started.delete(account);
			}
			if (!gracePermitted) {
				graceWarnLogged.delete(account);
			}
			if (!row?.desiredEnabled) endTeardown(account);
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
			if (
				(!enabled || revisionChanged || observerPolicyChanged) &&
				running &&
				!busy.has(account)
			) {
				stops.delete(account);
				busy.add(account);
				// bug.5268: a stale read is lost knowledge, not an Off, so its stop keeps
				// the active games; Off, a revision or a policy change still end them.
				const staleStop =
					staleTeardownAtMs.has(account) &&
					!revisionChanged &&
					!observerPolicyChanged;
				void running
					.stop(staleStop ? "stale" : undefined)
					.catch(() => {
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
				void existingObserver.handle
					.stop()
					.catch(() => {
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
				continue;
			}
			if (
				observeBoot &&
				active() &&
				row &&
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
				void observeBoot(row)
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
							await handle.stop().catch(() => {});
						} else {
							observers.set(account, {
								policyKey: desiredKey,
								handle,
								executedRevision: row.revision,
							});
						}
					})
					.catch(() => {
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
						!observerPolicyChanged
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
				const startExecution = observeBoot
					? existingObserver
						? ((existingObserver.executedRevision = row.revision),
							existingObserver.handle.enable()).then(
								() => (reason?: "stale") =>
									reason === "stale" && existingObserver.handle.suspend
										? existingObserver.handle.suspend()
										: existingObserver.handle.disable(),
							)
						: Promise.resolve(undefined)
					: boot
						? boot(row)
						: Promise.resolve(undefined);
				void startExecution
					.then(async (handle) => {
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
						if (!staleTeardownAtMs.has(account)) clearReenableBlocker(account);
						if (
							!active() ||
							!fence.allows(account, row.revision) ||
							controlsByAccount.get(account)?.revision !== row.revision
						) {
							await handle();
						} else {
							stops.set(account, { revision: row.revision, stop: handle });
							const teardownAt = staleTeardownAtMs.get(account);
							if (teardownAt !== undefined) {
								endTeardown(account);
								deps.emit(
									{
										event: EVENT_NAMES.POLY_MAKER_CONTROL,
										billing_account_id: account,
										revision: row.revision,
										phase: "lane_reenable_ok",
										elapsed_ms: Math.round(performance.now() - teardownAt),
									},
									"maker lane re-enabled after a stale control read",
								);
							}
							acknowledgeEnabled(row);
						}
					})
					.catch(async (error: unknown) => {
						// bug.5231: a failed start must say why (e.g. maker_recovery_stale).
						deps.emit(
							{
								event: EVENT_NAMES.POLY_MAKER_CONTROL,
								billing_account_id: account,
								revision: row.revision,
								phase: "enable_failed",
								error_code: recoveryErrorCode(error),
							},
							"maker execution start failed",
						);
						// Failed promotion must pass account recovery again, including any skipped IDs.
						if (existingObserver?.handle.recovery) {
							admitted.delete(account);
							await (
								existingObserver.handle.abortEnable ??
								existingObserver.handle.disable
							)
								.call(existingObserver.handle)
								.catch(() => {});
						}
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
					.finally(() => busy.delete(account));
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
					void recoverAccountModes({
						account: item.billingAccountId,
						modes: [item.mode],
						scanMap,
						stillCurrent: () =>
							active() && !controlsByAccount.has(item.billingAccountId),
						emitContext: { phase: "orphan_recovery" },
					})
						.catch((error: unknown) => {
							deps.emit(
								{
									event: EVENT_NAMES.POLY_MAKER_CONTROL,
									billing_account_id: item.billingAccountId,
									mode: item.mode,
									phase: "orphan_recovery_failed",
									error_code: recoveryErrorCode(error),
								},
								"maker orphan recovery failed",
							);
						})
						.finally(() => orphanRecovering.delete(key));
				}
			})
			.catch(() => {})
			.finally(() => {
				orphanSweeping = false;
			});
	};

	// Run independently of admission. A stalled pool must not queue sweeps.
	let nextPrune = 0;
	function prune() {
		if (!deps.pruneExpired || performance.now() < nextPrune) return;
		nextPrune = Number.POSITIVE_INFINITY;
		let retryMs = 3_600_000;
		const fields = {
			event: EVENT_NAMES.POLY_MAKER_STATE_PRUNED,
			build_sha: deps.buildSha,
			leader_epoch: deps.leaderEpoch,
		};
		void deps
			.pruneExpired(active)
			.then(
				(count) => {
					lastExpiry = { completed_at: new Date().toISOString(), count };
					deps.emit(
						{ ...fields, phase: "ok", ...lastExpiry },
						"maker recovery expiry complete",
					);
				},
				(error) => {
					retryMs = 60_000;
					deps.emit(
						{
							...fields,
							phase: "failed",
							error_class: readFailureClass(error),
						},
						"maker recovery expiry failed",
					);
				},
			)
			.finally(() => {
				nextPrune = performance.now() + retryMs;
			});
	}

	const poll = () => {
		flushHeartbeats();
		reconcile();
		if (!active()) return;
		prune();
		if (reading) return;
		reading = true;
		const readStarted = performance.now();
		void deps.store
			.listMakerControls(deps.environment)
			.then(async (rows) => {
				if (
					!active() ||
					performance.now() - readStarted > MAKER_CONTROL_READ_TIMEOUT_MS
				)
					return;
				if (deps.checkControls) rows = await deps.checkControls(rows);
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
						enabled: row.desiredEnabled,
						revision: row.revision,
						readAt: readStarted,
					});
				}
				reconcile();
				sweepOrphans();
				for (const row of rows) {
					if (row.environment !== deps.environment) continue;
					const account = row.billingAccountId;
					reportReenableBlocked(account, row.revision, row.desiredEnabled);
					if (row.desiredEnabled && admitted.get(account) === row.revision) {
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
							bootAt: performance.now(),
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
					// Do not race the asynchronous boot with a destructive orphan sweep.
					if (
						row.desiredEnabled &&
						row.priorEnabled &&
						deps.readVenue &&
						!observers.has(account) &&
						performance.now() - state.bootAt < 15000
					)
						continue;
					// bug.5307: the guard is keyed by revision. A pending recovery for an
					// older revision never holds a newer enable; an Off still waits.
					if (
						recovering.has(account) &&
						!(row.desiredEnabled && recovering.get(account) !== row.revision)
					) {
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
								.catch((error: unknown) =>
									deps.emit(
										{
											event: EVENT_NAMES.POLY_MAKER_CONTROL,
											billing_account_id: account,
											revision: row.revision,
											phase: "recovery_failed",
											error_code: recoveryErrorCode(error),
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
					const supersededRevision = recovering.get(account);
					if (
						supersededRevision !== undefined &&
						supersededRevision !== row.revision
					) {
						deps.emit(
							{
								event: EVENT_NAMES.POLY_MAKER_CONTROL,
								billing_account_id: account,
								revision: row.revision,
								superseded_revision: supersededRevision,
								phase: "recovery_superseded",
							},
							"maker recovery superseded by a newer enable revision",
						);
					}
					recovering.set(account, row.revision);
					const snapshot = state;
					void (async () => {
						const stillCurrent = () =>
							active() &&
							(row.desiredEnabled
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
						const resolvedVenue = deps.resolveVenue
							? await deps.resolveVenue(account).catch(() => null)
							: null;
						const modes: readonly LedgerMode[] = row.desiredEnabled
							? resolvedVenue
								? [resolvedVenue]
								: ["live", "paper"]
							: ["live", "paper"];
						const recovery = observers.get(account)?.handle.recovery;
						const candidates =
							row.desiredEnabled &&
							row.priorEnabled &&
							recovery?.revision === row.revision &&
							recovery.venue === resolvedVenue
								? recovery.markets()
								: undefined;
						if (
							row.desiredEnabled &&
							recovery?.markets().size &&
							(!candidates || (resolvedVenue === "live" && !deps.readVenue))
						)
							throw new Error("maker_recovery_binding");
						// A failed venue listing still sweeps every identifiable row, with no
						// retention, and can never admit execution on this pass.
						let venueUnread = false;
						const venue =
							candidates?.size && resolvedVenue === "live"
								? await deps.readVenue?.(account).catch((error: unknown) => {
										venueUnread = true;
										deps.emit(
											{
												event: EVENT_NAMES.POLY_MAKER_CONTROL,
												billing_account_id: account,
												revision: row.revision,
												phase: "venue_read_failed",
												error_code: recoveryErrorCode(error),
											},
											"maker venue read failed",
										);
										return undefined;
									})
								: undefined;
						if (!stillCurrent()) return;
						const listed = new Map(venue?.orders.map((o) => [o.orderId, o]));
						const retained: LedgerRow[] = [];
						for (const ids of candidates?.values() ?? []) ids.clear();
						const retain = (entry: LedgerRow) => {
							const id = entry.attributes?.condition_id;
							if (
								typeof id !== "string" ||
								!entry.order_id ||
								!candidates?.has(id) ||
								entry.billing_account_id !== account ||
								entry.mode !== resolvedVenue ||
								entry.target_id !== marketMakerTargetId(id) ||
								entry.attributes?.market_id !==
									`prediction-market:polymarket:${id}` ||
								entry.attributes.maker_cancel_ack ||
								typeof entry.attributes.token_id !== "string" ||
								entry.attributes.side !== "BUY" ||
								!(Number(entry.attributes.size_usdc) > 0) ||
								!["open", "pending"].includes(entry.status)
							)
								return false;
							const order = listed.get(entry.order_id);
							if (
								resolvedVenue === "live" &&
								(!order ||
									order.conditionId !== id ||
									order.tokenId !== entry.attributes.token_id ||
									order.side !== "BUY" ||
									Number(order.matchedSize) !== 0 ||
									Number(order.price) !==
										Number(entry.attributes.limit_price) ||
									Math.abs(
										Number(order.price) * Number(order.originalSize) -
											Number(entry.attributes.size_usdc),
									) > 1e-6)
							)
								return false;
							retained.push(entry);
							candidates.get(id)?.set(entry.order_id, {
								clientOrderId: entry.client_order_id,
								tokenId: entry.attributes.token_id,
								createdAtMs: entry.created_at.getTime(),
							});
							return true;
						};
						const complete = await recoverAccountModes({
							retain: candidates?.size && !venueUnread ? retain : undefined,
							account,
							modes,
							scanMap: snapshot.scans,
							stillCurrent,
							emitContext: { revision: row.revision },
						});
						if (!stillCurrent()) return;
						if (
							!quietAtStart ||
							busy.has(account) ||
							stops.has(account) ||
							(inflight.get(account) ?? 0) !== 0
						)
							snapshot.scans.clear();
						// A listed but unidentified order can be another signer or a lost ack.
						// Never cancel it or launch a replacement on that evidence.
						const unknown = venue?.orders.some(
							(o) =>
								candidates?.has(o.conditionId) &&
								!candidates.get(o.conditionId)?.has(o.orderId),
						);
						const count = candidates?.size;
						const stable =
							(!count || recovery?.markets().size === count) &&
							!(
								row.desiredEnabled &&
								row.priorEnabled &&
								deps.readVenue &&
								!recovery
							);
						const confirmed =
							!venueUnread &&
							!unknown &&
							stable &&
							quietAtStart &&
							complete &&
							!busy.has(account) &&
							!stops.has(account) &&
							(inflight.get(account) ?? 0) === 0;
						if (row.desiredEnabled) {
							if (confirmed) {
								recoveryBackoff.delete(account);
								lastSweepVerdict.delete(account);
								admitted.set(account, row.revision);
								acknowledgeEnabled(row);
								started.delete(account);
								reconcile();
							} else {
								// No session can manage these bids during backoff. Reuse
								// the sweep for the exact rows already matched this pass.
								if (retained.length && resolvedVenue) {
									for (const ids of candidates?.values() ?? []) ids.clear();
									await recoverAccountModes({
										account,
										modes: [resolvedVenue],
										scanMap: new Map(),
										stillCurrent,
										withdraw: retained,
										emitContext: { revision: row.revision },
									});
								}
								if (stillCurrent())
									lastSweepVerdict.set(account, {
										revision: row.revision,
										verdict: {
											venueUnread,
											unknownOrder: Boolean(unknown),
											unstable: !stable,
											notQuiet: !quietAtStart,
											incomplete: !complete,
										},
									});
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
						.catch((error: unknown) => {
							recordRecoveryBackoff(account, row.revision, row.desiredEnabled);
							deps.emit(
								{
									event: EVENT_NAMES.POLY_MAKER_CONTROL,
									billing_account_id: account,
									revision: row.revision,
									phase: "recovery_failed",
									error_code: recoveryErrorCode(error),
								},
								"maker recovery failed",
							);
						})
						.finally(() => {
							if (recovering.get(account) === row.revision)
								recovering.delete(account);
						});
				}
			})
			.catch((error: unknown) => {
				deps.emit(
					{
						event: EVENT_NAMES.POLY_MAKER_CONTROL,
						phase: "read_failed",
						elapsed_ms: Math.round(performance.now() - readStarted),
						error_class: readFailureClass(error),
						// bug.5293: which connection the poll used (`leader` or `read`).
						connection: readFailureConnection(error),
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
	function staleOnlyRefusal(account: string, revision?: number): boolean {
		const rev = fence.revision(account);
		if (rev === undefined || !active()) return false;
		if (revision !== undefined && revision !== rev) return false;
		if (!fence.staleOnly(account, rev)) return false;
		return admitted.get(account) === rev || staleTeardownAtMs.has(account);
	}
	return {
		revision(account: string) {
			return fence.revision(account);
		},
		/** True when a fresh control read shows this account Off at exactly `revision`. */
		isOff(account: string, revision: number): boolean {
			return fence.isOff(account, revision);
		},
		/** Ageless Off-at-revision for the entry journal's skip (bug.5242). */
		isOffAtRevision(account: string, revision: number): boolean {
			return fence.isOffAtRevision(account, revision);
		},
		/**
		 * bug.5291: the control read is stale and nothing else (enabled at this
		 * revision, refused only by the 5 s fence). Also true between the stale
		 * teardown and the suspend it triggers. Off, a new revision, a stopped
		 * runtime and a missing snapshot answer no.
		 */
		controlStale(account: string, revision?: number): boolean {
			return staleOnlyRefusal(account, revision);
		},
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
			// bug.5291: whether the composed gate refused this order because the
			// control read was stale and nothing else. The executor reports every
			// dispatch-fence refusal alike, so the cause is read here, per order.
			let staleRefusal = false;
			try {
				return await executor.placeIntent(
					{
						...intent,
						attributes: { ...intent.attributes, preview_control_revision: rev },
					},
					() => {
						const allowed =
							active() &&
							rev !== undefined &&
							admitted.get(account) === rev &&
							fence.allows(account, rev) &&
							(dispatchFence?.() ?? true);
						staleRefusal =
							!allowed && rev !== undefined && staleOnlyRefusal(account, rev);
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
					},
				);
			} catch (error) {
				if (staleRefusal && error instanceof Error)
					(error as Error & { fenceCause?: string }).fenceCause =
						"control_stale";
				throw error;
			} finally {
				inflight.set(account, (inflight.get(account) ?? 1) - 1);
			}
		},
		async stop(mode?: "handover") {
			closed = true;
			clearInterval(timer);
			fence.clear();
			if (!mode)
				await Promise.all(
					[...stops.values()].map((entry) => entry.stop().catch(() => {})),
				);
			stops.clear();
			staleTeardownAtMs.clear();
			lastSweepVerdict.clear();
			reenableBlockedSig.clear();
			reenableBlocker.clear();
			graceWarnLogged.clear();
			await Promise.all(
				[...observers.values()].map((entry) =>
					entry.handle.stop(mode).catch(() => {}),
				),
			);
			observers.clear();
		},
	};
}
