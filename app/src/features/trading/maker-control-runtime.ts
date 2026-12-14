// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	CancelOrderOutcome,
	GetOrderResult,
	OrderIntent,
	OrderReceipt,
} from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";
import { createMakerControlFence } from "./maker-control";
import { recoverMakerOrders } from "./maker-stop-recovery";
import type { LedgerMode, OrderLedger } from "./order-ledger.types";

type Control = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	desiredEnabled: boolean;
	revision: number;
	updatedAt: Date;
};
type Lane = { billingAccountId: string; venue: LedgerMode };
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
};

/** Leader-only control loop; all admission and observation decisions fail closed. */
export function startMakerControlRuntime(deps: {
	environment: string;
	leaderEpoch: number;
	buildSha: string | undefined;
	lanes: readonly Lane[];
	current(): boolean;
	emit(fields: Record<string, unknown>, message: string): void;
	store: {
		listMakerControls(
			environment: string,
			accounts: readonly string[],
		): Promise<Control[]>;
		setObservation(
			key: Control,
			value: {
				observedRevision: number;
				leaderEpoch: number;
				buildSha: string;
				stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
				observedAt: Date;
			},
		): Promise<void>;
	};
	ledger: OrderLedger;
	executor(account: string, venue: LedgerMode): Promise<Executor>;
}) {
	const observe = (
		row: Control,
		value: {
			observedRevision: number;
			stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
			observedAt: Date;
		},
	) =>
		deps.buildSha
			? deps.store.setObservation(row, {
					...value,
					leaderEpoch: deps.leaderEpoch,
					buildSha: deps.buildSha,
				})
			: Promise.resolve();
	const fence = createMakerControlFence();
	const stops = new Map<string, () => Promise<void>>();
	const busy = new Set<string>();
	const recovering = new Map<string, number>();
	const acknowledging = new Set<string>();
	const inflight = new Map<string, number>();
	// Recovery belongs to this leader instance and the exact durable revision.
	const admitted = new Map<string, number>();
	const enabledObservations = new Map<
		string,
		{ revision: number; at: number; pending: boolean }
	>();
	const acknowledgeEnabled = (row: Control) => {
		const account = row.billingAccountId;
		if (
			!active() ||
			admitted.get(account) !== row.revision ||
			!fence.allows(account, row.revision)
		)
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
		if (state.pending || performance.now() - state.at < 5_000) return;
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
			scan: { after?: string; complete: boolean };
		}
	>();
	let boot:
		| ((lane: Lane) => Promise<(() => Promise<void>) | undefined>)
		| undefined;
	let reading = false;
	let closed = false;
	const active = () => !closed && deps.current();
	const reconcile = () => {
		for (const lane of deps.lanes) {
			const account = lane.billingAccountId;
			const rev = fence.revision(account);
			const permitted =
				active() && rev !== undefined && fence.allows(account, rev);
			if (!permitted && admitted.has(account)) {
				admitted.delete(account);
				started.delete(account);
			}
			const enabled = permitted && admitted.get(account) === rev;
			const stop = stops.get(account);
			if (!enabled && stop && !busy.has(account)) {
				stops.delete(account);
				busy.add(account);
				void stop()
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
					.finally(() => busy.delete(account));
			} else if (enabled && !stop && !busy.has(account) && boot) {
				busy.add(account);
				void boot(lane)
					.then(async (handle) => {
						if (!handle) return;
						if (!active() || !fence.allows(account, rev)) await handle();
						else stops.set(account, handle);
					})
					.catch(() => {})
					.finally(() => busy.delete(account));
			}
		}
	};
	const poll = () => {
		reconcile();
		if (reading || !active()) return;
		reading = true;
		const readStarted = performance.now();
		void deps.store
			.listMakerControls(
				deps.environment,
				deps.lanes.map((lane) => lane.billingAccountId),
			)
			.then((rows) => {
				if (!active() || performance.now() - readStarted > 500) return;
				fence.clear();
				for (const row of rows) {
					if (row.environment !== deps.environment) continue;
					fence.update(row.billingAccountId, {
						enabled: row.desiredEnabled,
						revision: row.revision,
					});
				}
				reconcile();
				for (const row of rows) {
					if (row.environment !== deps.environment) continue;
					const account = row.billingAccountId;
					if (row.desiredEnabled && admitted.get(account) === row.revision) {
						acknowledgeEnabled(row);
						continue;
					}
					admitted.delete(account);
					const lane = deps.lanes.find(
						(candidate) => candidate.billingAccountId === account,
					);
					if (!lane) continue;
					let state = started.get(account);
					if (!state || state.revision !== row.revision) {
						state = {
							revision: row.revision,
							at:
								performance.now() -
								Math.max(0, Date.now() - row.updatedAt.getTime()),
							observedAt: 0,
							scan: { complete: true },
						};
						started.set(account, state);
					}
					if (recovering.has(account)) {
						const snapshot = state;
						if (
							recovering.get(account) !== row.revision &&
							!row.desiredEnabled &&
							!acknowledging.has(account) &&
							(snapshot.observedAt === 0 ||
								performance.now() - snapshot.observedAt >= 5_000)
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
						if (!quietAtStart) snapshot.scan = { complete: true };
						const executor = await deps.executor(account, lane.venue);
						const complete = await recoverMakerOrders({
							ledger: deps.ledger,
							scan: snapshot.scan,
							billingAccountId: account,
							mode: lane.venue,
							cancel: async (id) => {
								if (!stillCurrent()) throw new Error("maker_stop_superseded");
								const result = await executor.cancelOrderWithOutcome(id);
								deps.emit(
									{
										event: EVENT_NAMES.POLY_MAKER_CONTROL_CANCEL,
										billing_account_id: account,
										revision: row.revision,
										order_id: id,
										observed_at: new Date().toISOString(),
									},
									"maker cancellation answered",
								);
								return result;
							},
							read: (id) =>
								stillCurrent()
									? executor.getOrder(id)
									: Promise.reject(new Error("maker_stop_superseded")),
							report: (fields) =>
								deps.emit(
									{
										event: EVENT_NAMES.POLY_MAKER_CONTROL,
										billing_account_id: account,
										revision: row.revision,
										observed_at: new Date().toISOString(),
										...fields,
									},
									"maker recovery observation",
								),
						});
						if (!stillCurrent()) return;
						if (
							!quietAtStart ||
							busy.has(account) ||
							stops.has(account) ||
							(inflight.get(account) ?? 0) !== 0
						)
							snapshot.scan = { complete: true };
						const confirmed =
							quietAtStart &&
							complete &&
							!busy.has(account) &&
							!stops.has(account) &&
							(inflight.get(account) ?? 0) === 0;
						if (row.desiredEnabled) {
							if (confirmed) {
								admitted.set(account, row.revision);
								acknowledgeEnabled(row);
								started.delete(account);
								reconcile();
							}
							return;
						}
						if (
							confirmed &&
							(snapshot.status !== "STOPPED" ||
								performance.now() - snapshot.observedAt >= 5_000)
						) {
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
								performance.now() - snapshot.observedAt >= 5_000 ||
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
		setBoot(fn: typeof boot) {
			boot = fn;
			reconcile();
		},
		async place(account: string, executor: Executor, intent: OrderIntent) {
			const rev = fence.revision(account);
			inflight.set(account, (inflight.get(account) ?? 0) + 1);
			try {
				return await executor.placeIntent(intent, () => {
					const allowed =
						active() &&
						rev !== undefined &&
						admitted.get(account) === rev &&
						fence.allows(account, rev);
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
		async stop() {
			closed = true;
			clearInterval(timer);
			fence.clear();
			await Promise.all(
				[...stops.values()].map((stop) => stop().catch(() => {})),
			);
			stops.clear();
		},
	};
}
