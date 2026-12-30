// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/paper-accounts/server/paper-venue`
 * Purpose: The authorization + identity surface of a paper trading account.
 *   Paper placements used to skip `authorizeIntent` entirely and log
 *   `authorize_bypassed: true`; since 0082 a paper account owns a real
 *   connection row AND a real `poly_wallet_grants` row, so there is nothing
 *   left to bypass. This module runs the same decision sequence the live
 *   adapter runs, against the paper account's own rows.
 * Scope: Reads `poly_wallet_connections` (kind='paper'), `poly_wallet_grants`,
 *   and the `poly_copy_trade_fills` cap windows. No writes. No Privy, no
 *   chain, no signing — a paper account has no key material, so this produces
 *   a decision, never an `AuthorizedSigningContext`.
 * Invariants:
 *   - PAPER_ROWS_ONLY: every query filters `kind = 'paper'`. The mirror of
 *     `LIVE_ROWS_ONLY` in `privy-poly-trader-wallet.adapter.ts` — a tenant may
 *     hold one active row of each kind, and authorizing a paper intent off the
 *     live row (or vice versa) would charge one account's caps to the other.
 *   - SAME_DECISION_SEQUENCE: approvals stamp → grant presence → expiry →
 *     scope → per-order cap → daily cap → hourly fills cap, in that order,
 *     matching `PrivyPolyTraderWalletAdapter.authorizeIntent`. This holds for
 *     an ENROLLED paper experiment. An ordinary paper account runs a separate
 *     sequence (ONE_CAP_LAYER, bug.5197): approvals → grant presence → expiry →
 *     scope → one runaway fuse. It enforces no grant number; its only loss,
 *     capital and spend limit is the assignment guard `risk` policy. Enrollment
 *     is read first whenever the venue has an experiments port.
 *   - CAP_WINDOWS_ARE_MODE_SCOPED: the 24h spend and 1h fill-count windows
 *     filter `poly_copy_trade_fills.mode = 'paper'`, so a paper account's caps
 *     count paper activity only. Without this a tenant running both kinds
 *     would see its simulated orders consume its live daily cap.
 *   - FAIL_CLOSED: a missing paper connection, a missing grant, or an
 *     unreachable DB denies. Nothing here can return `ok: true` by default.
 *   - NO_FABRICATED_VALUES: `resolveAccount` returns the address and seed
 *     stored on the row. It does not derive the address (that is
 *     `derivePaperAccountAddress`, used only at provision time) and does not
 *     invent a seed for a row that somehow lacks one.
 * Side-effects: IO (SELECTs).
 * Links: https://poly.cognidao.org/knowledge/capability-plane-contract, migration 0082,
 *   app/src/adapters/server/wallet/privy-poly-trader-wallet.adapter.ts
 *   (the live counterpart of the decision sequence)
 * @public
 */

import {
	polyCopyTradeFills,
	polyWalletConnections,
	polyWalletGrants,
} from "@cogni/poly-db-schema";
import type { PaperCarryOverRead } from "@cogni/poly-market-provider/adapters/paper";
import type {
	AuthorizationFailure,
	OrderIntentSummary,
} from "@cogni/poly-wallet";
import { and, asc, desc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { notPositionTerminal } from "@/shared/db/order-ledger-predicates";
import { recordPlacementStage } from "@/shared/observability/placement-stage";
import {
	type PreviewPaperExperimentPort,
	paperExperimentCountedUsdc,
} from "./experiment-execution";

import { PAPER_RUNAWAY_FUSE_USDC_24H } from "./paper-runaway-fuse";
import { PAPER_CONNECTION_KIND } from "./provision-paper-account";

/**
 * Fill statuses that have USDC attached, live or simulated. Same list the live
 * adapter uses (`IN_FLIGHT_FILL_STATUSES`): counting only `filled` lets two
 * concurrent pending orders race past a cap.
 */
const IN_FLIGHT_FILL_STATUSES = [
	"pending",
	"open",
	"filled",
	"partial",
] as const;

/** `poly_copy_trade_{fills,decisions}.mode` value for simulated execution. */
const PAPER_LEDGER_MODE = "paper";

/** Identity of one tenant's paper account, read off its connection row. */
export interface PaperAccountIdentity {
	readonly connectionId: string;
	/**
	 * The synthetic address the account trades under. Address-shaped so every
	 * existing `lower(address)` join keeps working; NOT a keypair — nothing may
	 * sign for, fund, or observe it on chain.
	 */
	readonly funderAddress: `0x${string}`;
	/** Fixed-point USDC the account started with. */
	readonly seedUsdc: string;
}

/** Decision for one paper intent. No signing context exists to return. */
export type PaperAuthorizeResult =
	| { readonly ok: true; readonly grantId: string }
	| { readonly ok: false; readonly reason: AuthorizationFailure };

/**
 * Thrown by `resolveAccount` when the tenant has no usable paper account.
 * Separate from a denial: a denial is a decision about an intent, this is the
 * absence of the account the decision would be about.
 */
export class PaperAccountUnavailableError extends Error {
	constructor(
		public readonly billingAccountId: string,
		public readonly reason: "no_connection" | "backend_unreachable",
		cause?: unknown,
	) {
		super(
			`poly paper account unavailable for billingAccountId=${billingAccountId} (${reason})`,
		);
		this.name = "PaperAccountUnavailableError";
		if (cause !== undefined) this.cause = cause;
	}
}

/** Minimal fill row used to compute prior-boot carry-over inventory (bug.5372). */
export interface PaperCarryOverFillRow {
	readonly orderId: string | null;
	readonly clientOrderId: string;
	readonly side: string | null;
	readonly status: string;
	readonly shares: string | number | null;
	readonly price: string | number | null;
	readonly filledSizeUsdc: string | number | null;
	readonly atMs: string | number;
}

const PAPER_ORDER_BOOT_SHAPE = /^[0-9a-f]{12}$/;
const SELL_DUST_EPS = 1e-9;

function paperOrderBootId(orderId: string | null): string | null {
	if (!orderId) return null;
	const parts = orderId.split("-");
	if (parts.length !== 3) return null;
	const boot = parts[1];
	return boot && PAPER_ORDER_BOOT_SHAPE.test(boot) ? boot : null;
}

function positiveFinite(raw: string | number | null): number | null {
	if (raw === null) return null;
	const n = typeof raw === "number" ? raw : Number(raw);
	return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Compute prior-boot net LONG carry-over inventory via chronological FIFO
 * BUY/SELL retirement matching `retireMergedLotsFifo` (`SELL_DUST_EPS = 1e-9`),
 * netted across all targets and algorithms for one `(account, market, token)`
 * to mirror NautilusTrader's single `OmsType.NETTING` `PAPER-GATEWAY` position.
 *
 * Rows belonging to `currentBootId` are excluded because NT already holds them
 * in memory. Fails closed if any surviving lot has missing/non-positive cost.
 *
 * @public
 */
export function computePaperCarryOverPosition(
	rows: readonly PaperCarryOverFillRow[],
	currentBootId: string,
): PaperCarryOverRead {
	let hasPendingPriorBootBuy = false;
	const filled: Array<{
		clientOrderId: string;
		isSell: boolean;
		shares: number;
		costUsdc: number;
		atMs: number;
	}> = [];
	for (const row of rows) {
		if (paperOrderBootId(row.orderId) === currentBootId) continue;
		const isSell = (row.side ?? "BUY").toUpperCase() === "SELL";
		const shares = positiveFinite(row.shares);
		if (shares === null) {
			if (
				!isSell &&
				(row.status === "pending" ||
					row.status === "open" ||
					row.status === "partial")
			) {
				hasPendingPriorBootBuy = true;
			}
			continue;
		}
		const filledUsdc = positiveFinite(row.filledSizeUsdc);
		const price = positiveFinite(row.price);
		const costUsdc = filledUsdc ?? (price !== null ? price * shares : 0);
		const atMsRaw = Number(row.atMs);
		filled.push({
			clientOrderId: row.clientOrderId,
			isSell,
			shares,
			costUsdc,
			atMs: Number.isFinite(atMsRaw) ? atMsRaw : 0,
		});
	}
	filled.sort(
		(a, b) =>
			a.atMs - b.atMs ||
			(a.clientOrderId < b.clientOrderId
				? -1
				: a.clientOrderId > b.clientOrderId
					? 1
					: 0),
	);
	const lots: Array<{ shares: number; costUsdc: number }> = [];
	for (const row of filled) {
		if (!row.isSell) {
			lots.push({ shares: row.shares, costUsdc: row.costUsdc });
			continue;
		}
		let left = row.shares;
		while (left > SELL_DUST_EPS && lots.length > 0) {
			const head = lots[0];
			if (!head) break;
			if (head.shares <= left + SELL_DUST_EPS) {
				left -= head.shares;
				lots.shift();
			} else {
				const keep = head.shares - left;
				head.costUsdc =
					Number.isFinite(head.costUsdc) && head.costUsdc > 0
						? head.costUsdc * (keep / head.shares)
						: head.costUsdc;
				head.shares = keep;
				left = 0;
			}
		}
	}
	let remainingShares = 0;
	let remainingCost = 0;
	for (const lot of lots) {
		if (lot.shares <= SELL_DUST_EPS) continue;
		if (!Number.isFinite(lot.costUsdc) || lot.costUsdc <= 0) {
			throw new Error("paper_carry_over_invalid_cost");
		}
		remainingShares += lot.shares;
		remainingCost += lot.costUsdc;
	}
	const roundedShares = Number(remainingShares.toFixed(8));
	if (remainingShares <= SELL_DUST_EPS || roundedShares <= 0) {
		return hasPendingPriorBootBuy ? { kind: "pending" } : { kind: "flat" };
	}
	const rawAvg = remainingCost / remainingShares;
	if (!Number.isFinite(rawAvg) || rawAvg <= 0) {
		throw new Error("paper_carry_over_invalid_cost");
	}
	const avgPrice = Math.min(0.9999, Math.max(0.0001, rawAvg));
	return {
		kind: "held",
		shares: roundedShares,
		avgPrice: Number(avgPrice.toFixed(6)),
	};
}

/** The paper venue's authorization + identity surface. */
export interface PaperVenuePort {
	/** Dedicated experiment checks, injected by the trusted bootstrap. */
	experiments?: PreviewPaperExperimentPort;
	/** @throws {PaperAccountUnavailableError} when no active paper row exists. */
	resolveAccount(billingAccountId: string): Promise<PaperAccountIdentity>;
	/** Real grant decision for a paper intent. Never throws on a denial. */
	authorizeIntent(
		billingAccountId: string,
		intent: OrderIntentSummary,
		options?: { clientOrderId: string },
	): Promise<PaperAuthorizeResult>;
	/** Prior-boot net LONG inventory for restart reconciliation (bug.5372). */
	readCarryOverPosition?(params: {
		billingAccountId: string;
		marketId: string;
		tokenId: string;
		currentBootId: string;
	}): Promise<PaperCarryOverRead>;
}

/** The subset of a grant row the decision depends on. */
export interface PaperGrantFacts {
	readonly id: string;
	readonly scopes: readonly string[];
	readonly perOrderUsdcCap: number;
	readonly dailyUsdcCap: number;
	readonly hourlyFillsCap: number;
	readonly expiresAt: Date | null;
}

/**
 * Everything decidable WITHOUT the cap-window counters: approvals stamp, grant
 * presence, expiry, scope, per-order cap. Pure, so the sequence is unit-
 * testable and the DB wrapper can skip the two counter queries whenever one of
 * these already denies.
 *
 * @public
 */
export function evaluatePaperGrantPreconditions(input: {
	intent: OrderIntentSummary;
	tradingApprovalsReadyAt: Date | null;
	grant: PaperGrantFacts | null;
	now: Date;
	/** Default true. An ordinary paper account passes false (ONE_CAP_LAYER). */
	enforcePerOrderCap?: boolean;
}): PaperAuthorizeResult {
	// APPROVALS_BEFORE_PLACE — paper needs no on-chain approvals and has the
	// stamp written at provision time, so a NULL here means the row was not
	// created by `provisionPaperAccount`. Deny rather than assume.
	if (!input.tradingApprovalsReadyAt) {
		return { ok: false, reason: "trading_not_ready" };
	}
	const grant = input.grant;
	if (!grant) return { ok: false, reason: "no_active_grant" };
	if (grant.expiresAt && grant.expiresAt.getTime() <= input.now.getTime()) {
		return { ok: false, reason: "grant_expired" };
	}
	const requiredScope =
		input.intent.side === "BUY" ? "poly:trade:buy" : "poly:trade:sell";
	if (!grant.scopes.includes(requiredScope)) {
		return { ok: false, reason: "scope_missing" };
	}
	if (
		input.enforcePerOrderCap !== false &&
		input.intent.usdcAmount > grant.perOrderUsdcCap
	) {
		return { ok: false, reason: "cap_exceeded_per_order" };
	}
	return { ok: true, grantId: grant.id };
}

/**
 * The two window caps, given the counters. Pure.
 *
 * @public
 */
export function evaluatePaperCapWindows(input: {
	intent: OrderIntentSummary;
	grant: PaperGrantFacts;
	spent24hUsdc: number;
	fillsLastHour: number;
}): PaperAuthorizeResult {
	if (input.spent24hUsdc + input.intent.usdcAmount > input.grant.dailyUsdcCap) {
		return { ok: false, reason: "cap_exceeded_daily" };
	}
	if (input.fillsLastHour >= input.grant.hourlyFillsCap) {
		return { ok: false, reason: "cap_exceeded_hourly_fills" };
	}
	return { ok: true, grantId: input.grant.id };
}

/**
 * The only numeric spend limit an ordinary paper account meets in code. Pure.
 *
 * @public
 */
export function evaluatePaperRunawayFuse(input: {
	intent: OrderIntentSummary;
	grant: PaperGrantFacts;
	spent24hUsdc: number;
}): PaperAuthorizeResult {
	if (
		input.spent24hUsdc + input.intent.usdcAmount >
		PAPER_RUNAWAY_FUSE_USDC_24H
	) {
		return { ok: false, reason: "cap_exceeded_daily" };
	}
	return { ok: true, grantId: input.grant.id };
}

/**
 * Build the paper venue over a Drizzle handle.
 *
 * @param deps.db - Drizzle client. The hot path is cross-tenant (the mirror
 *   loop), so bootstrap passes the service client; every query below is
 *   tenant-keyed and kind-keyed in its predicate.
 * @param deps.now - Injected clock for tests.
 * @public
 */
export function createPaperVenue(deps: {
	db: PostgresJsDatabase<Record<string, unknown>>;
	hotPathDb?: PostgresJsDatabase<Record<string, unknown>>;
	now?: () => Date;
	experiments?: PreviewPaperExperimentPort;
}): PaperVenuePort {
	const now = deps.now ?? (() => new Date());
	const authDb = deps.hotPathDb ?? deps.db;

	async function readPaperConnection(
		db: PostgresJsDatabase<Record<string, unknown>>,
		billingAccountId: string,
	): Promise<{
		id: string;
		funderAddress: string | null;
		paperSeedUsdc: string | null;
		tradingApprovalsReadyAt: Date | null;
	} | null> {
		const rows = await db
			.select({
				id: polyWalletConnections.id,
				funderAddress: polyWalletConnections.funderAddress,
				paperSeedUsdc: polyWalletConnections.paperSeedUsdc,
				tradingApprovalsReadyAt: polyWalletConnections.tradingApprovalsReadyAt,
			})
			.from(polyWalletConnections)
			.where(
				and(
					eq(polyWalletConnections.billingAccountId, billingAccountId),
					// PAPER_ROWS_ONLY.
					eq(polyWalletConnections.kind, PAPER_CONNECTION_KIND),
					isNull(polyWalletConnections.revokedAt),
				),
			)
			.limit(1);
		return rows[0] ?? null;
	}

	return {
		...(deps.experiments ? { experiments: deps.experiments } : {}),
		async resolveAccount(
			billingAccountId: string,
		): Promise<PaperAccountIdentity> {
			let row: Awaited<ReturnType<typeof readPaperConnection>>;
			try {
				if (deps.experiments) {
					const historical =
						await deps.experiments.resolveCleanupIdentity(billingAccountId);
					if (historical) return historical;
				}
				row = await readPaperConnection(deps.db, billingAccountId);
			} catch (err) {
				throw new PaperAccountUnavailableError(
					billingAccountId,
					"backend_unreachable",
					err,
				);
			}
			if (!row) {
				throw new PaperAccountUnavailableError(
					billingAccountId,
					"no_connection",
				);
			}
			// `provisionPaperAccount` writes both columns on every paper row, and
			// 0082's `paper_requires_seed` CHECK holds the seed non-null. A NULL
			// here means the row was hand-written around both — surface it instead
			// of substituting a value.
			if (!row.funderAddress || row.paperSeedUsdc === null) {
				throw new PaperAccountUnavailableError(
					billingAccountId,
					"no_connection",
				);
			}
			return {
				connectionId: row.id,
				funderAddress: row.funderAddress as `0x${string}`,
				seedUsdc: row.paperSeedUsdc,
			};
		},

		async authorizeIntent(
			billingAccountId: string,
			intent: OrderIntentSummary,
			options?: { clientOrderId: string },
		): Promise<PaperAuthorizeResult> {
			try {
				// ONE_STATEMENT (bug.5129, ported from the live adapter): the active
				// paper connection, its latest non-revoked grant, enrollment and the
				// cap-window counters come back from ONE statement on the hot-path
				// pool. It used to be up to five serial statements, each queued for
				// the trading pool's connection; on preview that wait spent the
				// dispatch fence. Decision order and every deny reason are unchanged.
				const experimentPort = deps.experiments !== undefined;
				// Enrolled maker callers already inserted this pending row; the
				// experiment counters exclude only that exact commitment.
				const experimentCounts = experimentPort && options !== undefined;
				// CAPS_COUNT_INTENTS + CAP_WINDOWS_ARE_MODE_SCOPED. Filter on
				// `created_at` (intent insertion), not `observed_at` (upstream fill
				// time), so replayed historical target activity cannot backdate caps.
				const capWindow = (window: "24h" | "1h", experiment: boolean) =>
					and(
						eq(polyCopyTradeFills.billingAccountId, billingAccountId),
						eq(polyCopyTradeFills.mode, PAPER_LEDGER_MODE),
						...(experiment && options
							? [ne(polyCopyTradeFills.clientOrderId, options.clientOrderId)]
							: []),
						gte(
							polyCopyTradeFills.createdAt,
							window === "24h"
								? sql`now() - interval '24 hours'`
								: sql`now() - interval '1 hour'`,
						),
						experiment
							? sql`(${polyCopyTradeFills.status} in ('pending','open','partial','filled') or ${polyCopyTradeFills.attributes}->>'preview_dispatch_reserved'='true')`
							: inArray(polyCopyTradeFills.status, [
									...IN_FLIGHT_FILL_STATUSES,
								]),
					);
				const spent24h = (experiment: boolean) =>
					sql<
						string | number | null
					>`(select coalesce(sum(${experiment ? paperExperimentCountedUsdc : sql`coalesce((${polyCopyTradeFills.attributes}->>'size_usdc')::numeric, 0)`}), 0) from ${polyCopyTradeFills} where ${capWindow("24h", experiment)})`;
				const fillsLastHour = (experiment: boolean) =>
					sql<
						string | number | null
					>`(select count(*) from ${polyCopyTradeFills} where ${capWindow("1h", experiment)})`;
				const none = sql<null>`null`;

				const statementStartedAt = performance.now();
				const [row] = await authDb
					.select({
						connectionId: polyWalletConnections.id,
						tradingApprovalsReadyAt:
							polyWalletConnections.tradingApprovalsReadyAt,
						grant: polyWalletGrants,
						// ONE_CAP_LAYER: enrollment decides whether grant numbers are
						// enforced. A venue built without an experiments port (deploy
						// qualification) treats every account as ordinary.
						enrolled: experimentPort
							? sql<boolean>`exists(select 1 from poly_paper_experiments where billing_account_id=${billingAccountId} and not (retired_at is not null and assignment_id is null and reserved_action_key is null))`
							: sql<boolean>`false`,
						ordinarySpent24h: spent24h(false),
						// Read only where the decision can use it: an enrolled account
						// without a client order id counts ordinary rows for both caps.
						ordinaryFillsLastHour:
							experimentPort && !experimentCounts ? fillsLastHour(false) : none,
						experimentSpent24h: experimentCounts ? spent24h(true) : none,
						experimentFillsLastHour: experimentCounts
							? fillsLastHour(true)
							: none,
						// Server-side execution time, evaluated last in the select list
						// (approximate: excludes parse and result transfer).
						dbExecMs: sql<
							string | number | null
						>`extract(epoch from (clock_timestamp() - statement_timestamp())) * 1000`,
					})
					.from(polyWalletConnections)
					.leftJoin(
						polyWalletGrants,
						and(
							eq(polyWalletGrants.billingAccountId, billingAccountId),
							eq(polyWalletGrants.walletConnectionId, polyWalletConnections.id),
							isNull(polyWalletGrants.revokedAt),
						),
					)
					.where(
						and(
							eq(polyWalletConnections.billingAccountId, billingAccountId),
							// PAPER_ROWS_ONLY; one active paper row per tenant (tenant_active_idx).
							eq(polyWalletConnections.kind, PAPER_CONNECTION_KIND),
							isNull(polyWalletConnections.revokedAt),
						),
					)
					.orderBy(desc(polyWalletGrants.createdAt))
					.limit(1);
				// Same wait-vs-statement split the live authorize writes to place_timing:
				// wall = pool acquire wait + network + execution; exec = execution only.
				recordPlacementStage(
					"authorize_db_wall_ms",
					Math.round(performance.now() - statementStartedAt),
				);
				const dbExecMs = Number(row?.dbExecMs ?? Number.NaN);
				if (Number.isFinite(dbExecMs))
					recordPlacementStage("authorize_db_exec_ms", Math.round(dbExecMs));

				if (!row) return { ok: false, reason: "no_connection" };

				const grantRow = row.grant;
				const grant: PaperGrantFacts | null = grantRow
					? {
							id: grantRow.id,
							scopes: grantRow.scopes,
							perOrderUsdcCap: Number(grantRow.perOrderUsdcCap),
							dailyUsdcCap: Number(grantRow.dailyUsdcCap),
							hourlyFillsCap: grantRow.hourlyFillsCap,
							expiresAt: grantRow.expiresAt,
						}
					: null;
				const enrolled = row.enrolled === true;

				const preconditions = evaluatePaperGrantPreconditions({
					intent,
					tradingApprovalsReadyAt: row.tradingApprovalsReadyAt,
					grant,
					now: now(),
					enforcePerOrderCap: enrolled,
				});
				if (!preconditions.ok || grant === null) return preconditions;

				const countsAsExperiment = enrolled && options !== undefined;
				const spent24hUsdc = Number(
					(countsAsExperiment
						? row.experimentSpent24h
						: row.ordinarySpent24h) ?? 0,
				);

				if (!enrolled) {
					return evaluatePaperRunawayFuse({ intent, grant, spent24hUsdc });
				}

				return evaluatePaperCapWindows({
					intent,
					grant,
					spent24hUsdc,
					fillsLastHour: Number(
						(countsAsExperiment
							? row.experimentFillsLastHour
							: row.ordinaryFillsLastHour) ?? 0,
					),
				});
			} catch {
				// FAIL_CLOSED — identical to the live adapter: any DB failure denies.
				return { ok: false, reason: "backend_unreachable" };
			}
		},

		async readCarryOverPosition(params: {
			billingAccountId: string;
			marketId: string;
			tokenId: string;
			currentBootId: string;
		}): Promise<PaperCarryOverRead> {
			const MARKET_PREFIX = "prediction-market:polymarket:";
			const bare = params.marketId.startsWith(MARKET_PREFIX)
				? params.marketId.slice(MARKET_PREFIX.length)
				: params.marketId;
			const marketCandidates = [
				...new Set([params.marketId, bare, `${MARKET_PREFIX}${bare}`]),
			];
			const atMs = sql<string>`(CASE
				WHEN ${polyCopyTradeFills.attributes}->>'last_fill_increase_ms' ~ '^[0-9]{1,15}$'
					THEN (${polyCopyTradeFills.attributes}->>'last_fill_increase_ms')::bigint
				ELSE ceil(extract(epoch from ${polyCopyTradeFills.updatedAt}) * 1000)::bigint
			END)`;
			const filledSizeUsdc = sql<string | null>`CASE
				WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
					THEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc'
				ELSE NULL
			END`;
			// Uses deps.db (serviceDb), NOT the 1-connection hotPathDb.
			const rows = await deps.db
				.select({
					orderId: polyCopyTradeFills.orderId,
					clientOrderId: polyCopyTradeFills.clientOrderId,
					side: sql<string | null>`${polyCopyTradeFills.attributes}->>'side'`,
					status: polyCopyTradeFills.status,
					shares: polyCopyTradeFills.shares,
					price: polyCopyTradeFills.price,
					filledSizeUsdc,
					atMs,
				})
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, params.billingAccountId),
						inArray(polyCopyTradeFills.marketId, marketCandidates),
						eq(polyCopyTradeFills.mode, PAPER_LEDGER_MODE),
						sql`${polyCopyTradeFills.attributes}->>'token_id' = ${params.tokenId}`,
						notPositionTerminal,
						sql`COALESCE(NULLIF(split_part(${polyCopyTradeFills.orderId}, '-', 2), ''), '') IS DISTINCT FROM ${params.currentBootId}`,
						sql`(${polyCopyTradeFills.shares} > 0 OR (COALESCE(upper(${polyCopyTradeFills.attributes}->>'side'), 'BUY') <> 'SELL' AND ${polyCopyTradeFills.status} IN ('pending', 'open', 'partial')))`,
					),
				)
				.orderBy(asc(atMs), asc(polyCopyTradeFills.clientOrderId));
			return computePaperCarryOverPosition(rows, params.currentBootId);
		},
	};
}
