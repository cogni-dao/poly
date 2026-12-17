// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/trading/order-ledger.types`
 * Purpose: Port interface + row/snapshot types for the Postgres-backed order ledger. Every placement path reads/writes through this port; adapter is the Drizzle implementation in `order-ledger.ts`.
 * Scope: Pure type surface. No drizzle imports, no I/O.
 * Invariants: LEDGER_PORT_SHAPE_IS_STABLE — adding fields is a breaking change. INSERT_BEFORE_PLACE is a caller invariant, not a ledger one.
 * Side-effects: none
 * Public types: `LedgerRow` (includes `synced_at`, `position_lifecycle`, `mode`), `LedgerStatus`, `LedgerMode`, `LedgerPositionLifecycle`, `StateSnapshot`, `TenantBinding`, `InsertPendingInput` (extends TenantBinding; carries `intent.attributes.token_id` for the per-token atomic cap-check), `RecordDecisionInput` (extends TenantBinding), `ListRecentOptions` (tenant-required), `ListOpenOrPendingOptions`, `UpdateStatusInput`, `SyncHealthSummary`, `OrderLedger` (snapshotState takes `(target_id, billing_account_id)`; `cumulativeIntentForMarketToken` takes `(billing_account_id, market_id, token_id)` per bug.5004 `CAP_IS_PER_TOKEN_ID`).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md
 * @public
 */

import type {
	OrderIntent,
	OrderReceipt,
	VenueFillRole,
} from "@cogni/poly-market-provider";

export type { VenueFillRole };

/** Canonical status set for `poly_copy_trade_fills.status` (migration 0027 CHECK). */
export type LedgerStatus =
	| "pending"
	| "open"
	| "filled"
	| "partial"
	| "canceled"
	| "error";

/**
 * Typed position lifecycle for rows that have or had wallet exposure. NULL
 * means the order row has not produced a position yet.
 */
export type LedgerPositionLifecycle =
	| "unresolved"
	| "open"
	| "closing"
	| "closed"
	| "resolving"
	| "winner"
	| "redeem_pending"
	| "redeemed"
	| "loser"
	| "dust"
	| "abandoned";

/**
 * Row shape returned by `listRecent` — mirrors `polyCopyTradeFills` $inferSelect
 * but with the fields the read APIs + mirror-coordinator actually consume.
 * Extra columns (`attributes`, `created_at`, `updated_at`, `synced_at`) surface as-is.
 *
 * `synced_at` is NULL until the reconciler first touches the row
 * (SYNCED_AT_WRITTEN_ON_EVERY_SYNC invariant — see task.0328 CP3).
 */
export interface LedgerRow {
	target_id: string;
	fill_id: string;
	observed_at: Date;
	client_order_id: string;
	order_id: string | null;
	/** Read-only accepted share evidence; capacity helpers never turn intent into holdings. */
	readonly executed_shares?: number;
	status: LedgerStatus;
	position_lifecycle: LedgerPositionLifecycle | null;
	attributes: Record<string, unknown> | null;
	/** Last time the reconciler received a typed CLOB response for this row. NULL = never checked. */
	synced_at: Date | null;
	created_at: Date;
	updated_at: Date;
	/**
	 * Tenant the row belongs to. Required by the per-tenant order-reconciler so
	 * it can route `getOrder` through the correct `PolyTradeExecutor` (each
	 * tenant has their own CLOB API creds derived from their Privy signer).
	 */
	billing_account_id: string;
	/**
	 * Execution mode stamped on the row at write-time by the ledger
	 * (MODE_STAMPED_FROM_ACCOUNT — `order-ledger.ts`). `live` rows are
	 * real CLOB orders; `paper` rows are simulated by the paper sidecar but
	 * otherwise participate in cap accounting identically. Schema default is
	 * `'live'` (migration 0049). Pre-cutover rows on paper-enforced envs
	 * (cand-a / preview) keep their inherited `'live'` label — no retroactive
	 * backfill ships in task.5003 because the only candidate signal
	 * (`decisions.intent->>'mode' = 'paper'`) has historical false positives
	 * on PROD from the per-target trapdoor era. New activity rebuilds paper
	 * analytics from scratch.
	 */
	mode: LedgerMode;
}

/**
 * Execution mode stamped on every fill / decision row. Resolved per write from
 * the row's own billing account (`poly_wallet_connections.kind`) via the
 * ledger's `resolveExecutionMode` dep — the account is the single authority.
 * Pair with `VENUE_RESOLVED_FROM_ACCOUNT` (poly-trade-executor.ts), which
 * dispatches on the same resolver.
 */
export type LedgerMode = "live" | "paper";

/**
 * Generic per-(market_id, token_id) intent-aggregate row. Trading-vocabulary
 * only — names "intent," "shares," "usdc." Consumers (copy-trade) overlay
 * mirror-specific shape (`MirrorPositionView`) on top via their own aggregator.
 *
 * Quantities are intent-based (computed from `attributes.size_usdc /
 * attributes.limit_price`) and include rows in `pending | open | filled |
 * partial`, excluding `canceled | error | closed` and `position_lifecycle`
 * past `closing`. TRADING_IS_GENERIC: this type knows nothing about mirrors.
 */
export interface PositionIntentAggregate {
	market_id: string;
	token_id: string;
	/** BUY shares minus SELL shares on this `(market_id, token_id)`. */
	net_shares: number;
	/** Sum of `size_usdc` on BUY rows only. */
	gross_usdc_in: number;
	/** Sum of `size_usdc / limit_price` on BUY rows only. */
	gross_shares_in: number;
}

/**
 * State snapshot the mirror-coordinator hands to `decide()`. Caller translates
 * into `RuntimeState`. The ledger owns the SELECTs; `decide()` stays pure.
 *
 * **Fail-closed**: on DB error the adapter returns zeroes/empty arrays —
 * never throws into the coordinator.
 */
export interface StateSnapshot {
	today_spent_usdc: number;
	fills_last_hour: number;
	/**
	 * `client_order_id` values placed by this tenant for this target within the
	 * `DEDUP_WINDOW_IS_BOUNDED` window (bug.5023 — see `order-ledger.ts`).
	 * Used by plan-mirror's `already_placed` gate. Older COIDs that fall
	 * outside the window are caught by the PK `(target_id, fill_id)`
	 * ON CONFLICT DO NOTHING backstop on insert — they cannot cause duplicate
	 * placements. **Note**: see `placed_fill_ids` — after the `clientOrderIdFor`
	 * shape change (multi-tenant PK fix), the COID stored on a pre-cutover row
	 * will not match a freshly computed COID for the same `(target_id, fill_id)`;
	 * `placed_fill_ids` is the durable membership key.
	 */
	already_placed_ids: string[];
	/**
	 * `fill_id` values placed by this tenant for this target within the
	 * `DEDUP_WINDOW_IS_BOUNDED` window (bug.5023). The real idempotency key: a
	 * fill already on record should not be re-mirrored regardless of which COID
	 * shape produced its row. Outside-window fills are caught by the PK
	 * backstop on insert.
	 */
	placed_fill_ids: string[];
	/**
	 * Per-(market_id, token_id) intent aggregates for the target's active fills.
	 * Empty array on fail-closed read OR when the target has no active fills.
	 * Generic shape — copy-trade's mirror-pipeline overlays mirror semantics
	 * on top via `aggregatePositionRows()` from `@/features/algorithms/copy-trade`.
	 */
	position_aggregates: PositionIntentAggregate[];
}

/** Bounded enum of cancel reasons. Stored on `attributes.reason`. */
export type LedgerCancelReason =
	| "target_exited_market"
	| "ttl_expired"
	| "stale_resting_layer_up"
	| "position_gap_reconciled"
	| "position_gap_runtime_safety"
	| "multi_target_position_gap_unsupported"
	| "assignment_retired"
	| "assignment_liveness_unavailable"
	// Quote session (task.1791071054): a planned re-quote, a blocked plan's
	// safety withdrawal, and the stop handle / restart cleanup.
	| "quote_replaced"
	// task.1791071082: an eager cancel of a bid the latest book made stale.
	| "quote_stale"
	| "quote_facts_blocked"
	| "quote_session_stopped"
	| "quote_receipt_write_failed"
	/** task.1791071063: late-settle bid whose market closed, resolved or changed winner, or the job stopped. */
	| "late_settle_ineligible"
	/** task.1791071063: the venue dropped a late-settle bid at market close (no fill). */
	| "late_settle_venue_closed";

/**
 * Algorithm family whose quote session owns and cancels its own resting
 * orders (task.1791071054). The resting sweep skips its open rows younger than
 * `SELF_MANAGED_SWEEP_AFTER_MINUTES`; an older open row means its session is
 * gone, so the sweep cancels it.
 */
export const SELF_MANAGED_QUOTE_ALGORITHM_ID = "poly.market-maker.two-sided";
export const SELF_MANAGED_SWEEP_AFTER_MINUTES = 10;

/**
 * One (target, algorithm, token) group of a tenant's ledger rows in one market
 * whose position is not terminal. Executed figures are realized fills only;
 * resting intent is counted in `open_orders`, never as held shares.
 */
export interface MarketExposureRow {
	/** Latest ledger update for an included positive fill, a conservative pause bound. */
	last_execution_update_ms?: number | null;
	target_id: string;
	algorithm_id: string | null;
	token_id: string | null;
	executed_shares: number;
	executed_usdc: number;
	open_orders: number;
}

/** Durable unresolved execution accounting, separate from cancellation proof. */
export interface FillAccountingPending {
	/** Conflicting cumulative quantities require a fresh exact-order read before completion. */
	quantityConflict?: boolean;
	/** Latest authenticated liveness observations; neither proves final fill accounting. */
	restingObservedAtMs?: number;
	nonRestingObservedAtMs?: number;
	billingAccountId: string;
	mode: LedgerMode;
	conditionId: string;
	tokenId: string;
	orderId: string;
	clientOrderId: string;
	matchedShares: number | null;
	limitPrice: number | null;
	firstPositiveAtMs: number | null;
	latestMatchedIncreaseAtMs: number | null;
}

export interface MarketExposureRecoveryOptions {
	/** Check prior acceptance for this session, including already settled orders. */
	entry?: {
		targetId: string;
		algorithmId: string;
		tokenIds: readonly string[];
		enteredAtMs: number;
	};
	mode: LedgerMode;
	/** Client order identities whose exact included contribution is required. */
	orderIds?: readonly string[];
}

export interface MarketExposureOrderContribution {
	/** Canonical order/accounting ownership, independent of holding lifecycle. */
	unresolved: boolean;
	/** Persisted placement-window bound, never inferred from recovery observation time. */
	createdAtMs: number;
	/** Exact validated durable completion token; a null matched floor denotes proven zero execution. Absence never proves completion. */
	resolvedPending: FillAccountingPending | null;
	status: LedgerStatus;
	positionLifecycle: LedgerPositionLifecycle | null;
	positionIncluded: boolean;
	/** Authenticated cumulative accounting before position-lifecycle exclusion. */
	recordedShares: number | null;
	recordedCostUsdc: number | null;
	recordedFillSource: "clob_associated_trades" | "paper_order_receipt" | null;
	clientOrderId: string;
	orderId: string | null;
	tokenId: string | null;
	targetId: string;
	algorithmId: string | null;
	shares: number;
	costUsdc: number;
}

export type MakerExposureSnapshot = {
	billingAccountId: string;
	mode: LedgerMode;
	conditionId: string;
} & (
	| {
			status: "available";
			rows: MarketExposureRow[];
			orderContributions: MarketExposureOrderContribution[];
			entryAccepted?: boolean;
			pending: FillAccountingPending[];
			complete: true;
	  }
	| {
			status: "unavailable";
			reason:
				| "missing_identity"
				| "overflow"
				| "inconsistent_data"
				| "read_failure";
	  }
);

/**
 * One (market, token) group of an algorithm's executed fills since a time
 * (task.1791071078). Unlike `MarketExposureRow` it keeps position-terminal
 * rows: a redeemed or closed position still carries its cost.
 */
export interface AlgorithmExposureRow {
	/** Live maker risk only. Pending submissions are reservations, never fills. */
	unidentified_usdc?: number;
	market_id: string;
	token_id: string | null;
	executed_shares: number;
	executed_usdc: number;
}

/**
 * Thrown by `insertPending` when the partial unique index
 * `poly_copy_trade_fills_one_open_per_market` rejects a second open row for
 * the same `(billing_account_id, target_id, market_id)` where the existing row
 * has not been position-closed (`attributes.closed_at IS NULL`). Pipeline
 * converts to `skip/already_resting`. task.5001 / task.5006.
 */
/** Cancellation merged durably, but authenticated resting evidence retains ownership. */
export class PendingCancelLivenessConflictError extends Error {
	readonly code = "pending_cancel_liveness_conflict" as const;
	constructor(readonly marker: FillAccountingPending) {
		super("pending_cancel_liveness_conflict");
		this.name = "PendingCancelLivenessConflictError";
	}
}

export class AlreadyRestingError extends Error {
	readonly code = "already_resting" as const;
	constructor(
		readonly billing_account_id: string,
		readonly target_id: string,
		readonly market_id: string,
	) {
		super(
			`AlreadyRestingError: open mirror order exists for (${billing_account_id}, ${target_id}, ${market_id})`,
		);
		this.name = "AlreadyRestingError";
	}
}

/**
 * Thrown by `insertPending` when the tenant's active intent for a (market,
 * token) would exceed the caller-provided per-leg cap. Unlike the target-scoped
 * `AlreadyRestingError`, this protects aggregate exposure across all copy
 * targets for the same billing account.
 *
 * bug.5004 (`CAP_IS_PER_TOKEN_ID`): the cap is scoped per `token_id`, so a
 * hedged binary can accumulate up to `max_intent_usdc` on each side
 * independently. The opposite-side intent does NOT count toward `current_intent_usdc`.
 */
export class PositionCapReachedError extends Error {
	readonly code = "position_cap_reached" as const;
	constructor(
		readonly billing_account_id: string,
		readonly market_id: string,
		readonly token_id: string,
		readonly current_intent_usdc: number,
		readonly proposed_intent_usdc: number,
		readonly max_intent_usdc: number,
	) {
		super(
			`PositionCapReachedError: active intent ${current_intent_usdc} + ${proposed_intent_usdc} exceeds ${max_intent_usdc} for (${billing_account_id}, ${market_id}, ${token_id})`,
		);
		this.name = "PositionCapReachedError";
	}
}

/** Subset of `LedgerRow` returned by `findOpenForMarket` / `findStaleOpen`. */
export interface OpenOrderRow {
	/** Exact outcome asset; null only on legacy rows. */
	token_id: string | null;
	client_order_id: string;
	/** Null until placement returns and `markOrderId` runs. */
	order_id: string | null;
	status: LedgerStatus;
	billing_account_id: string;
	target_id: string;
	market_id: string;
	created_at: Date;
	/**
	 * Execution venue this row was written under, stamped at insert from the
	 * writing account's own connection kind (MODE_STAMPED_FROM_ACCOUNT). The
	 * reconciler reads it to size the unplaced grace per venue: a paper
	 * placement is a synchronous loopback call, so "still in flight" is not a
	 * possibility the way it is against the live CLOB.
	 */
	mode: LedgerMode;
	/**
	 * Resting order's limit price extracted from `attributes.limit_price`. Null
	 * when the row predates the field or the value is malformed. Used by the
	 * BUY-side staleness check (bug.5035) to decide cancel-then-place vs skip.
	 */
	limit_price: number | null;
	/**
	 * Ledger `fill_id`. Set by the tenant `findOpenForMarket` read; a quote
	 * session uses its `sessionId:` prefix to touch only its own rows.
	 */
	fill_id?: string;
	/** Quote level string extracted from `attributes.quote_level`, if present. */
	quote_level?: string | null;
	/** Order notional size extracted from `attributes.size_usdc`, if present. */
	size_usdc?: number | null;
	/** Bounded planner/runtime metadata extracted from `attributes.placement_meta`. */
	placement_meta?: Record<string, unknown> | null;
	/** Confirmed cumulative execution already saved on this exact order. */
	executed_shares?: number;
	executed_usdc?: number;
}

/** Tenant attribution required by every write into `poly_copy_trade_*`. */
export interface TenantBinding {
	/** Data column. FK → billing_accounts.id. */
	billing_account_id: string;
	/** RLS key column. FK → users.id. */
	created_by_user_id: string;
}

/**
 * Per-tenant context envelope (bug.5022). Construct once per per-tenant inner
 * loop (mirror-pipeline `processFill`, per-request route handler) and pass to
 * `OrderLedger.forTenant(ctx)` to obtain a `TenantOrderLedger` whose every
 * method closes over the tenant. Compile-time guarantee that no caller can
 * read or write tenant-scoped rows without naming the tenant.
 *
 * `created_by_user_id` drives PostgreSQL RLS — the adapter wraps each method
 * in `withTenantScope(appDb, ctx.created_by_user_id, ...)` so the row-level
 * security policy on `poly_copy_trade_{fills,decisions}` (keyed on
 * `current_setting('app.current_user_id', true)`) becomes the runtime
 * backstop even if SQL drift drops an explicit `.where()` clause.
 *
 * Same shape as `TenantBinding`; named separately because `TenantBinding`
 * lives inside individual write-input types whose `target_id` field is
 * still required, while `TenantContext` is the standalone envelope passed
 * to `forTenant()`.
 *
 * See https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md ORDER_LEDGER_TENANT_CONTEXT_ENVELOPE.
 */
export type TenantContext = {
	billing_account_id: string;
	created_by_user_id: string;
};

/** Input to `insertPending` — shape captured at decide-time. */
export interface InsertPendingInput extends TenantBinding {
	target_id: string;
	fill_id: string;
	observed_at: Date;
	intent: OrderIntent;
	/** Persisted in the same transaction before the fill becomes dispatchable. */
	input_snapshot?: OrderLedgerAlgorithmInputSnapshot;
	/**
	 * Optional atomic cap for active tenant × market × token intent. When
	 * present AND `intent.attributes.token_id` is set, the DB adapter locks
	 * `(billing_account_id, market_id, token_id)`, re-sums active intent for
	 * that token, and rejects the insert with `PositionCapReachedError` if it
	 * would exceed this bound. Copy-trading passes `max_usdc_per_condition`
	 * here so concurrent target pollers cannot race through the read-side
	 * pre-check.
	 *
	 * bug.5004 (`CAP_IS_PER_TOKEN_ID`): the atomic check is scoped per
	 * token_id; the opposite side of a binary does NOT count against this
	 * token's cap.
	 *
	 * **Bypass contract** (intentional, mirrored by `mirror-pipeline.ts`'s
	 * read-side pre-check): when `intent.attributes.token_id` is missing OR
	 * empty-string (`buildIntent`'s defensive fallback when the upstream fill
	 * has no `asset`), the atomic cap-check is SKIPPED entirely. We prefer
	 * "fail open on malformed fill" over "scope cap to empty-string token +
	 * silently match no rows + leak past the cap". The bypass also applies to
	 * SELL intents (NO_SELL_IN_MIRROR — sells never go through this cap) and
	 * any caller that has not yet opted into the per-token contract.
	 */
	max_market_intent_usdc?: number;
}

/** Input to `recordDecision` — one row per `decide()` outcome, including skips. */
export interface OrderLedgerAlgorithmLineage {
	algorithm_id: string;
	algorithm_version_id: string;
	config_hash: string;
	input_snapshot_id: string;
	assignment_id: string;
	correlation_id: string;
}

/** Exact validated planner input addressed by lineage.input_snapshot_id. */
export interface OrderLedgerAlgorithmInputSnapshot {
	input_snapshot_id: string;
	algorithm_id: string;
	input_contract_version: string;
	canonical_input: unknown;
	quality: Record<string, unknown>;
}

export interface RecordDecisionInput extends TenantBinding {
	target_id: string;
	fill_id: string;
	outcome: "placed" | "skipped" | "error";
	reason: string | null;
	intent: Record<string, unknown>;
	receipt: Record<string, unknown> | null;
	decided_at: Date;
	/** Canonical planner provenance; absent only for legacy non-registry callers. */
	lineage?: OrderLedgerAlgorithmLineage;
	/** Persisted atomically with the diagnostic decision row when present. */
	input_snapshot?: OrderLedgerAlgorithmInputSnapshot;
}

/**
 * Options for `listRecent` — used by the read API.
 *
 * `billing_account_id` is **required** so the read is tenant-scoped at the
 * adapter layer. The orders route resolves the caller's billing account from
 * the session before calling. Cross-tenant reads (the mirror enumerator) have
 * never used `listRecent` and have no legitimate need to — they read via
 * dedicated cross-tenant ports.
 */
export interface ListRecentOptions {
	billing_account_id: string;
	limit?: number;
	target_id?: string;
}

/** Options for the tenant-scoped dashboard position read model. */
export interface ListTenantPositionsOptions {
	billing_account_id: string;
	statuses?: LedgerStatus[];
	limit?: number;
}

/** Options for `listOpenOrPending` — used by the reconciler tick. */
export interface ListOpenOrPendingOptions {
	/** Only return rows older than this many milliseconds. Default 30000. */
	olderThanMs?: number;
	/** Max rows to return. Default 200. */
	limit?: number;
}

/** Affirmative no-order evidence; absence and transport failure remain ambiguous. */
export interface NonExecutionProof {
	source:
		| "executor_authorize_denied"
		| "pre_dispatch_retirement"
		| "venue_explicit_rejection";
	reason: string;
	observed_at: string;
}

/** Authenticated final cumulative execution observation for this exact order. */
export type FinalOrderObservation =
	| VenueGetOrderFinalObservation
	| VenueTradeHistoryFinalObservation
	| VenueCancelFinalObservation;

/** The exact order read (`getOrder`) reported it canceled with this cumulative fill. */
export interface VenueGetOrderFinalObservation {
	source: "venue_get_order";
	order_id: string;
	status: "canceled";
	filled_size_usdc: number;
	observed_at: string;
	fill_evidence:
		| "explicit_zero_size_matched"
		| "clob_associated_trades"
		| "paper_order_receipt";
}

/**
 * bug.5135 — the venue answered not_found for this exact order (cancel and
 * `getOrder`), and a complete authenticated CLOB trade-history read since its
 * placement attributed zero trades to its order id. Zero execution only.
 */
export interface VenueTradeHistoryFinalObservation {
	source: "venue_trade_history";
	order_id: string;
	status: "canceled";
	filled_size_usdc: 0;
	observed_at: string;
	fill_evidence: "clob_order_trades_zero";
}

/**
 * bug.5136 — paper cancel (`POST /orders/{id}/cancel -> 204`) proves under the
 * sidecar lock that the resting order was pending with zero fills and canceled.
 */
export interface VenueCancelFinalObservation {
	source: "venue_cancel";
	order_id: string;
	status: "canceled";
	filled_size_usdc: number;
	observed_at: string;
	fill_evidence: "paper_order_receipt";
}

/** Input to `updateStatus` — reconciler writes new CLOB-derived status. */
export interface UpdateStatusInput {
	fill_accounting_pending?: FillAccountingPending;
	/** Exact positive accounting, or an unknown marker with gated authoritative zero-execution proof. */
	fill_accounting_resolution?: {
		matchedShares: number;
		complete: true;
		expectedPending: FillAccountingPending;
	};
	client_order_id: string;
	status: LedgerStatus;
	/** Updated filled size in USDC — stored into `attributes.filled_size_usdc`. */
	filled_size_usdc?: number;
	/** Stamp order_id if the adapter returns it on a late acknowledgement. */
	order_id?: string;
	/** Realized fill data observed by the reconciler. Undefined skips the column update. */
	fill_price?: number;
	total_shares?: number;
	fees_usdc?: number;
	/** Verified cumulative fill accounting source; absent means unverified. */
	realized_fill_source?: "clob_associated_trades" | "paper_order_receipt";
	/** Proven venue execution role when `realized_fill_source = "clob_associated_trades"`. */
	venue_fill_role?: VenueFillRole;
	/**
	 * Machine-readable promotion reason stored in `attributes.reason`.
	 * Used by the reconciler to distinguish "clob_not_found" cancelations from
	 * normal user/market cancelations. Mirrors the pattern of `markError` →
	 * `attributes.error`.
	 */
	reason?: string;
	final_order_observation?: FinalOrderObservation;
	/** maker-ledger-lane: route indexed single-row settlement onto the trading pool instead of service pool. */
	hot?: boolean;
}

/** Input to clear ledger exposure after a token is no longer held. */
export interface MarkPositionClosedByAssetInput {
	billing_account_id: string;
	token_id: string;
	close_order_id?: string;
	close_client_order_id?: string;
	reason?: "manual_close" | "refresh_no_position";
	closed_at: Date;
}

/** Input to mirror redeem/resolution lifecycle into the ledger read model. */
export interface MarkPositionLifecycleByConditionIdInput {
	billing_account_id: string;
	condition_id: string;
	lifecycle: LedgerPositionLifecycle;
	updated_at: Date;
}

/** Input to mirror asset-scoped redeem lifecycle into the ledger read model. */
export interface MarkPositionLifecycleByAssetInput {
	billing_account_id: string;
	token_id: string;
	lifecycle: LedgerPositionLifecycle;
	updated_at: Date;
	terminal_correction?: "redeem_reorg";
}

export interface LiveFillMissingFeeProvenanceRow {
	billing_account_id: string;
	target_id: string;
	fill_id: string;
	client_order_id: string;
	order_id: string;
	market_id: string;
	shares: number;
	price: number | null;
	fees_usdc: number | null;
	observed_at: Date;
	created_at: Date;
	attributes: Record<string, unknown> | null;
	attempts: number;
	transient_failures: number;
}

export interface ListLiveFillsMissingFeeProvenanceInput {
	limit?: number;
	maxAccounts?: number;
	afterBillingAccountId?: string | null;
	excludeAccountIds?: readonly string[];
	now?: Date;
}

export interface ListLiveFillsMissingFeeProvenanceResult {
	rows: LiveFillMissingFeeProvenanceRow[];
	nextAccountCursor: string | null;
}

export interface RecordLiveFillFeeProvenanceInput {
	billingAccountId: string;
	clientOrderId: string;
	orderId: string;
	realizedShares: number;
	venueFillRole: VenueFillRole;
	tradeIds: readonly string[];
	verifiedAt: Date;
}

export type RecordLiveFillFeeProvenanceOutcome =
	| "stamped_maker"
	| "stamped_non_maker"
	| "already_proven"
	| "skipped_ineligible"
	| "skipped_mismatch";

export interface RecordLiveFillFeeProvenanceRetryInput {
	billingAccountId: string;
	clientOrderId: string;
	orderId: string;
	permanentBudget: boolean;
	reason: string;
	nextRetryAt: Date;
	maxPermanentAttempts?: number;
}

export interface RecordLiveFillFeeProvenanceRetryResult {
	applied: boolean;
	exhausted: boolean;
	attempts: number;
	transientFailures: number;
}

/**
 * Aggregate freshness stats returned by `syncHealthSummary`.
 * Used by GET /api/v1/poly/internal/sync-health.
 *
 * `oldest_synced_row_age_ms` — age in ms of the least-recently-synced row
 *   that HAS a non-null `synced_at`. Null when no row has ever been synced.
 *   Never-synced rows are counted in `rows_never_synced` instead.
 *
 * SYNC_HEALTH_IS_PUBLIC invariant (task.0328 CP4).
 */
export interface SyncHealthSummary {
	oldest_synced_row_age_ms: number | null;
	rows_stale_over_60s: number;
	rows_never_synced: number;
}

/**
 * Tenant-scoped order ledger surface (bug.5022). Obtained via
 * `OrderLedger.forTenant(ctx)`; methods close over the tenant so callers
 * cannot accidentally read or write another tenant's rows. Each method is
 * wrapped in `withTenantScope(appDb, ctx.created_by_user_id, ...)` so
 * Postgres RLS on `poly_copy_trade_{fills,decisions}` is the runtime
 * backstop even if SQL drift drops an explicit `.where()` clause.
 *
 * v0 carries the mirror-pipeline surface only. task.5012 widens this to
 * cover the API-route surface (`listRecent`, `listTenantPositions`,
 * `dailyTradeCounts`, `markPositionLifecycleByAsset`,
 * `markPositionClosedByAsset`) and migrates `privy-poly-trader-wallet.adapter`
 * + `wallet-analysis/copy-trade-pnl-service` onto the same envelope.
 *
 * @public
 */
export interface TenantOrderLedger {
	/**
	 * Read runtime state for a target under this tenant. Same fail-closed
	 * semantics as the root `snapshotState` (zeroes + warn log on DB error;
	 * never throws). The four queries inside (spend, rate, COID dedup,
	 * position aggregates) all filter on `(billing_account_id, target_id)` —
	 * fixing the pre-bug.5022 leak where only `target_id` filtered and
	 * cross-tenant fills polluted `position_aggregates`.
	 */
	snapshotState(target_id: string): Promise<StateSnapshot>;

	/**
	 * Per-(tenant, market, token) cap-relevant USDC. Same semantics as the
	 * root method; tenant scope closed over.
	 */
	cumulativeIntentForMarketToken(
		market_id: string,
		token_id: string,
	): Promise<number>;

	/**
	 * Insert a `pending` row scoped to this tenant. `input` no longer needs
	 * `billing_account_id` or `created_by_user_id` (stamped from `ctx`). Returns
	 * the execution mode written to the row so the caller can dispatch the
	 * placement through the same venue without re-resolving mutable account
	 * state.
	 */
	insertPending(input: TenantScopedInsertPendingInput): Promise<LedgerMode>;

	/** Exact immutable operation lookup, RLS-scoped; no dispatch authority. */
	readOperation(target_id: string, fill_id: string): Promise<LedgerRow | null>;

	/** Save normal receipt accounting on the exact tenant ledger PK under RLS. */
	markReceipt(
		target_id: string,
		fill_id: string,
		receipt: import("@cogni/poly-market-provider").OrderReceipt,
	): Promise<void>;

	/** True only for the committed insert winner; errors are never permission to dispatch. */
	claimPending(
		input: TenantScopedInsertPendingInput,
	): Promise<{ inserted: boolean; mode: LedgerMode }>;

	/**
	 * Partial-unique-index existence check scoped to this tenant.
	 */
	hasOpenForMarket(args: {
		target_id: string;
		market_id: string;
		token_id: string;
	}): Promise<boolean>;

	/**
	 * All open rows for this tenant's `(target_id, market_id, token_id)` slot.
	 */
	findOpenForMarket(args: {
		target_id: string;
		market_id: string;
		token_id: string;
	}): Promise<OpenOrderRow[]>;

	/** Explicit market-wide cleanup for unsupported configurations only. */
	findOpenForMarketSafetyCancellation(args: {
		target_id: string;
		market_id: string;
	}): Promise<OpenOrderRow[]>;

	/**
	 * Non-terminal exposure in one market, grouped by (target, algorithm, token):
	 * realized shares and USDC plus open order count. Groups with neither are
	 * omitted. Throws on DB error; callers treat the read as unavailable.
	 */
	marketExposure(market_id: string): Promise<MarketExposureRow[]>;
	marketExposureSnapshot?(
		market_id: string,
		options: MarketExposureRecoveryOptions,
	): Promise<MakerExposureSnapshot>;

	/**
	 * task.1791071078 — this tenant's executed shares and USDC for one
	 * algorithm, grouped by (market, token), over rows created at or after
	 * `since`, position-terminal rows included. Groups with no executed shares
	 * are omitted. The market-maker lane's loss stop and budget read it.
	 * Throws on DB error; callers treat the read as unavailable.
	 */
	algorithmExposureSince(args: {
		algorithm_id: string;
		since: Date;
	}): Promise<AlgorithmExposureRow[]>;

	/**
	 * Append a `poly_copy_trade_decisions` row scoped to this tenant. `input`
	 * no longer needs `billing_account_id` or `created_by_user_id` (stamped
	 * from `ctx`).
	 */
	recordDecision(input: TenantScopedRecordDecisionInput): Promise<void>;
}

/** Tenant-scoped variant of `InsertPendingInput` (bug.5022). */
export type TenantScopedInsertPendingInput = Omit<
	InsertPendingInput,
	keyof TenantBinding
> & {
	/**
	 * The venue the caller's executor already dispatches to, resolved once for
	 * its lifetime (task.1791071082: the quote session's lane venue). Skips the
	 * per-write venue read; omit to resolve from the account as before.
	 */
	mode_override?: LedgerMode;
	/**
	 * DECISION_IN_FIRST_INSERT (task.1791071082) — write this decision row (and
	 * its input snapshot) in the SAME tenant transaction, before the pending
	 * row. Both commit or neither does, so the decision still lands before the
	 * venue call and one transaction replaces two on the app connection.
	 */
	with_decision?: Omit<TenantScopedRecordDecisionInput, "mode_override">;
};

/**
 * maker-ledger-lane decision 2 (task.1791071088) — the self-managed quote
 * family's pending row, written by `OrderLedger.insertQuotePending` as ONE
 * INSERT on the trading pool. The tenant is explicit (`billing_account_id`,
 * `created_by_user_id` from the session's own tenant) and the mode is the
 * session's fixed venue. No input snapshot and no cap ride with it: the
 * snapshot is written by the decision-row flush the placement awaits.
 */
export type QuotePendingInput = Omit<
	InsertPendingInput,
	"input_snapshot" | "max_market_intent_usdc"
> & { mode: LedgerMode };

/**
 * maker-ledger-lane decision 3 (task.1791071088) — one entry of a batched
 * decision-row flush: a decision row, an input snapshot, or both, of ONE
 * tenant. `OrderLedger.writeDecisionBatch` writes a billing account's entries
 * in one statement.
 */
export interface DecisionBatchRow {
	readonly tenant: TenantContext;
	readonly mode: LedgerMode;
	/** The decision row; null for a snapshot-only entry. */
	readonly decision: Omit<
		TenantScopedRecordDecisionInput,
		"mode_override" | "input_snapshot"
	> | null;
	/** The evaluation's input snapshot (content-addressed); null when already written. */
	readonly input_snapshot: OrderLedgerAlgorithmInputSnapshot | null;
}

/** Tenant-scoped variant of `RecordDecisionInput` (bug.5022). */
export type TenantScopedRecordDecisionInput = Omit<
	RecordDecisionInput,
	keyof TenantBinding
> & {
	/** Use the venue already stamped on the related order; omit for pre-order skips. */
	mode_override?: LedgerMode;
};

/**
 * Order ledger port. Production adapter is `createOrderLedger({ db })` in
 * `order-ledger.ts`; tests use `FakeOrderLedger` from
 * `adapters/test/trading/fake-order-ledger`. Every placement path in the poly
 * app reads + writes through this interface.
 *
 * Tenant-scoped reads + writes go via `forTenant(ctx)` — see bug.5022 +
 * `https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md` ORDER_LEDGER_TENANT_CONTEXT_ENVELOPE.
 * The unscoped methods kept on this root remain for back-compat; task.5012
 * migrates each one onto the tenant-scoped surface (or, for explicitly
 * cross-tenant ops like `findStaleOpen`, names them as such and keeps them
 * on the root permanently).
 *
 * @public
 */
export interface OrderLedger {
	/**
	 * Return a `TenantOrderLedger` whose every method closes over `ctx` and
	 * runs under `withTenantScope(appDb, ctx.created_by_user_id, ...)`. The
	 * canonical entry point for per-tenant reads + writes (bug.5022).
	 */
	forTenant(ctx: TenantContext): TenantOrderLedger;

	/**
	 * Read runtime state for a target. Fail-closed on DB error: returns
	 * zeroes/empty arrays plus an error log on the caller's logger — never throws.
	 *
	 * @deprecated Use `forTenant(ctx).snapshotState(target_id)` instead. This
	 * legacy two-arg form filters on `target_id` only and leaks cross-tenant
	 * `position_aggregates` (bug.5022). Kept temporarily for non-mirror-pipeline
	 * callers; tracked for removal in task.5012.
	 */
	snapshotState(
		target_id: string,
		billing_account_id: string,
	): Promise<StateSnapshot>;

	/**
	 * Sum the cap-relevant USDC component of all `poly_copy_trade_fills` rows
	 * for this tenant × market × token. Used by the mirror sizing policy to
	 * enforce a per-(tenant, market, token_id) position cap.
	 *
	 * bug.5004 (`CAP_IS_PER_TOKEN_ID`): scope is `(billing_account_id, market_id,
	 * attributes->>'token_id')`. YES + NO outcome tokens of the same conditionId
	 * have independent budgets. Each side of a hedged binary can accumulate up
	 * to `max_usdc_per_condition` without interference from the other side.
	 * Operator-level dollar bound lives at `authorizeIntent` (daily / hourly
	 * grant caps), not here.
	 *
	 * Full intended reservation (at least accepted execution) for every active
	 * pending/open/partial/filled/error row, including ambiguous failures with
	 * no order ID. Cancellation releases only its unexecuted remainder after
	 * authenticated exact-order final execution proof; explicit pre-dispatch
	 * denial can release only in the absence of contradictory execution.
	 * Holding closure excludes only finished holdings, never unresolved orders.
	 *
	 * Cross-target by design (the cap is on the tenant's exposure to a market×
	 * token, not per-target). Fail-closed: returns `Infinity` on DB error so
	 * the caller skips the placement rather than mis-allowing it.
	 *
	 * Mirrored by `ledger-lifecycle::ledgerCountedIntentUsdc` for the in-memory
	 * FakeOrderLedger.
	 *
	 * Links: bug.5004, bug.5050, bug.0430.
	 */
	cumulativeIntentForMarketToken(
		billing_account_id: string,
		market_id: string,
		token_id: string,
	): Promise<number>;

	/**
	 * Insert a `pending` row. Idempotent by PK `(target_id, fill_id)` — a repeat
	 * of the same pair is a no-op (ON CONFLICT DO NOTHING). Stores `size_usdc`
	 * / `side` / `market_id` / `limit_price` / `target_wallet` in `attributes`
	 * so the read API + dashboard don't need to re-derive from the intent blob.
	 */
	insertPending(input: InsertPendingInput): Promise<void>;

	/** Transition pending → filled/open/partial, stamping the `order_id`. */
	markOrderId(params: {
		client_order_id: string;
		receipt: OrderReceipt;
		/** Authenticated exact-order read. Invalid final cancellation accounting rejects the write. */
		observation?: "venue_get_order";
	}): Promise<void>;

	/** Transition pending → error. `error` is stored in `attributes.error`. */
	markError(params: {
		client_order_id: string;
		error: string;
		non_execution_proof?: NonExecutionProof;
	}): Promise<void>;

	/** Transition any → canceled. Writes `attributes.reason` and optional atomic cancel ack. task.5001, bug.5136, story.5041. */
	markCanceled(params: {
		fill_accounting_pending?: FillAccountingPending;
		client_order_id: string;
		reason: LedgerCancelReason;
		/** Explicit venue `canceled` ack; paper rows record `VenueCancelFinalObservation`. */
		confirmed_cancel?: { order_id: string; observed_at: string };
		/** Live maker confirmed cancel ack coalesced into the single hot-pool cancel write. */
		maker_cancel_ack?: {
			billingAccountId: string;
			mode: LedgerMode;
			orderId: string;
			observedAt: string;
			observationStartedAtMs?: number;
		};
	}): Promise<void>;

	/**
	 * Clear DB-derived position exposure after a token is no longer held.
	 * Keeps historical rows, writes `position_lifecycle='closed'`, and stamps
	 * `attributes.closed_at` as close timestamp metadata.
	 */
	markPositionClosedByAsset(
		input: MarkPositionClosedByAssetInput,
	): Promise<number>;

	/**
	 * Mirror asset-scoped redeem lifecycle into position rows. Redeem burns a
	 * concrete CTF positionId/token_id, so this is the canonical write path for
	 * redeem pipeline state. Terminal lifecycles are preserved unless the input
	 * explicitly represents a chain reorg correction from `redeemed` back to
	 * `redeem_pending`.
	 */
	markPositionLifecycleByAsset(
		input: MarkPositionLifecycleByAssetInput,
	): Promise<number>;

	/**
	 * Mirror a condition-level redeem/resolution lifecycle into position rows so
	 * dashboard and automation can agree on one typed DB read model. Matches
	 * either explicit `attributes.condition_id` or promoted `market_id` values.
	 */
	markPositionLifecycleByConditionId(
		input: MarkPositionLifecycleByConditionIdInput,
	): Promise<number>;

	/**
	 * Existence check on the partial unique index slot. True iff any row for
	 * `(billing_account_id, target_id, market_id)` has `status IN
	 * ('pending','open','partial') AND attributes.closed_at IS NULL`.
	 * Fail-closed: returns `true` on DB error.
	 */
	hasOpenForMarket(args: {
		billing_account_id: string;
		target_id: string;
		market_id: string;
		token_id: string;
	}): Promise<boolean>;

	/** All open rows for `(billing_account_id, target_id, market_id)`. */
	findOpenForMarket(args: {
		billing_account_id: string;
		target_id: string;
		market_id: string;
		token_id: string;
	}): Promise<OpenOrderRow[]>;

	/**
	 * All rows across all tenants whose `created_at < now() - max_age_minutes`
	 * AND `status IN ('pending','open','partial')`. Used by the TTL sweeper.
	 */
	findStaleOpen(args: {
		max_age_minutes: number;
		excludeCopyMirror?: boolean;
	}): Promise<OpenOrderRow[]>;

	/**
	 * Append-only `poly_copy_trade_decisions` insert. Called for EVERY decide()
	 * outcome — placed, skipped, or error — so divergence analysis at P4 cutover
	 * has a complete record independent of what landed in the fills ledger.
	 */
	recordDecision(input: RecordDecisionInput): Promise<void>;

	/**
	 * maker-ledger-lane decision 2 (task.1791071088) — the self-managed quote
	 * family's pending row: one INSERT on the trading pool (service role, the
	 * service pool where no trading pool is configured) with the explicit tenant
	 * and mode of `input`. Refuses any other algorithm family; RLS stays on every
	 * other writer. Commits before the caller's venue call; the partial unique
	 * index still raises `AlreadyRestingError`. No fallback: a failure throws.
	 */
	insertQuotePending(input: QuotePendingInput): Promise<void>;

	/**
	 * maker-ledger-lane decision 3 (task.1791071088) — write every entry of ONE
	 * billing account (snapshots and decision rows) in ONE statement on the
	 * trading pool. Rejects entries of mixed tenants; throws on failure or on an
	 * input-snapshot content collision, in which case nothing of the batch's
	 * decision rows is written.
	 */
	writeDecisionBatch(rows: readonly DecisionBatchRow[]): Promise<void>;

	/**
	 * Read the N most recent rows for the caller's tenant — primary surface for
	 * the orders read API. `billing_account_id` is required; the adapter applies
	 * a WHERE clamp so the response never surfaces another tenant's rows.
	 * Default limit 50. Ordered by `observed_at DESC` to match the dashboard card.
	 */
	listRecent(opts: ListRecentOptions): Promise<LedgerRow[]>;

	/**
	 * Tenant-scoped position read model for dashboard page-loads. Reads
	 * `poly_copy_trade_fills` only; CLOB is background reconciliation input.
	 */
	listTenantPositions(opts: ListTenantPositionsOptions): Promise<LedgerRow[]>;

	/**
	 * Daily executed-trade counts for the dashboard chart. SQL-aggregates
	 * `poly_copy_trade_fills` by UTC day with the same predicate as
	 * `shouldCountLedgerTrade` (filled_size_usdc > 0, or status in
	 * filled/partial with size_usdc > 0). Avoids the LIMIT-truncation bug
	 * that hits when an account has more recent rows than the listTenantPositions
	 * cap can return (bug.5012 pattern; cf. wallet-analysis-service.ts daily-counts).
	 * Throws on DB error — caller wraps with the existing
	 * `positions_read_model_unavailable` warning.
	 */
	dailyTradeCounts(opts: {
		billing_account_id: string;
		capturedAt: Date;
		windowDays: number;
	}): Promise<Array<{ day: string; n: number }>>;

	/**
	 * Bounded recovery of pending/open/partial/error and unproven canceled
	 * rows. Ordered by the latest attempt/venue timestamp, then creation/ID;
	 * every attempted outcome rotates behind untouched rows. Default limit200.
	 */
	listOpenOrPending(opts?: ListOpenOrPendingOptions): Promise<LedgerRow[]>;

	/** Persist a live cancel acknowledgement without claiming final accounting. */
	recordMakerCancelAck?(opts: {
		billingAccountId: string;
		mode: LedgerMode;
		clientOrderId: string;
		orderId: string;
		observedAt: string;
		observationStartedAtMs?: number;
	}): Promise<void>;
	/**
	 * Keyset recovery pages for one maker account and mode. Includes unresolved
	 * pre-marker canceled/error orders; completed fill/cancel proofs stay excluded.
	 */
	listMakerRecoveryPage?(opts: {
		billingAccountId: string;
		mode: LedgerMode;
		market?: { targetId: string; marketId: string };
		after?: string;
		afterHasOrderId?: boolean;
		proof?: boolean;
	}): Promise<LedgerRow[]>;
	/** Distinct (account, mode) pairs with unresolved market-maker rows, bounded to 100. */
	listUnresolvedMakerAccounts?(): Promise<
		Array<{ billingAccountId: string; mode: LedgerMode }>
	>;
	/** story.5041 — explicit self-managed quote open-row read on `service_read` pool (off shared `appDb`). */
	findOpenForMakerMarket?(args: {
		billing_account_id: string;
		created_by_user_id: string;
		target_id: string;
		market_id: string;
		token_id: string;
	}): Promise<OpenOrderRow[]>;
	/** story.5041 — explicit self-managed market exposure read on `service_read` pool (off shared `appDb`). */
	readMakerMarketExposure?(args: {
		billing_account_id: string;
		created_by_user_id: string;
		market_id: string;
	}): Promise<MarketExposureRow[]>;
	readMakerMarketExposureSnapshot?(
		args: MarketExposureRecoveryOptions & {
			billing_account_id: string;
			created_by_user_id: string;
			market_id: string;
		},
	): Promise<MakerExposureSnapshot>;
	/** story.5041 — explicit self-managed algorithm exposure read on `service_read` pool (off shared `appDb`). */
	readMakerAlgorithmExposureSince?(args: {
		billing_account_id: string;
		created_by_user_id: string;
		algorithm_id: string;
		since: Date;
	}): Promise<AlgorithmExposureRow[]>;

	/** Cross-tenant candidate scan + single-row provenance writers for self-healing fee provenance (bug.5162). */
	listLiveFillsMissingFeeProvenance?(
		opts?: ListLiveFillsMissingFeeProvenanceInput,
	): Promise<ListLiveFillsMissingFeeProvenanceResult>;
	recordLiveFillFeeProvenance?(
		input: RecordLiveFillFeeProvenanceInput,
	): Promise<RecordLiveFillFeeProvenanceOutcome>;
	recordLiveFillFeeProvenanceRetry?(
		input: RecordLiveFillFeeProvenanceRetryInput,
	): Promise<RecordLiveFillFeeProvenanceRetryResult>;

	/**
	 * Overwrite `status` (and optionally `filled_size_usdc` / `order_id`) on
	 * the row identified by `client_order_id`. Touches `updated_at`.
	 *
	 * Called by the order reconciler and explicit user refresh — no page-load
	 * route should drive status after placement.
	 */
	updateStatus(input: UpdateStatusInput): Promise<void>;

	/**
	 * Bulk-stamp `synced_at = now()` on the rows whose `client_order_id` values
	 * are in the given array. Called once per reconciler tick after iterating all
	 * rows for which `getOrder` returned a typed answer (found OR not_found).
	 *
	 * Rows where `getOrder` threw (network error) are NOT included — their
	 * staleness grows until the next successful check.
	 *
	 * No-op when the array is empty (no SQL emitted).
	 *
	 * SYNCED_AT_WRITTEN_ON_EVERY_SYNC invariant (task.0328 CP3).
	 */
	markSynced(client_order_ids: string[]): Promise<void>;
	/** Scheduling only: never changes venue truth, fills, or synced_at. */
	markReconcileAttempted(client_order_ids: string[]): Promise<void>;

	/**
	 * Return aggregate sync-freshness stats for the health endpoint.
	 * One DB round-trip (three filtered aggregates in a single SELECT).
	 *
	 * SYNC_HEALTH_IS_PUBLIC invariant (task.0328 CP4).
	 */
	syncHealthSummary(): Promise<SyncHealthSummary>;
}
