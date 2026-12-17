// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/trading/algorithm-exposure`
 * Purpose: Share ledger exposure aggregation with the authorized condition read.
 * Scope: Queries on the supplied database handle; caller owns authorization and transaction.
 * Invariants: Account and algorithm filters apply to every query; condition reads retain original groups.
 * Side-effects: Postgres reads.
 * Links: https://poly.cognidao.org/knowledge/capability-plane-contract
 */
import type { Database } from "@cogni/db-client";
import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import { and, eq, gte, sql } from "drizzle-orm";
import {
	intendedReservation,
	pendingFillAccounting,
	unidentifiedLiveOrder,
} from "@/shared/db/order-ledger-predicates";
import {
	FILL_ACCOUNTING_QUANTITY_TOLERANCE,
	parseFillAccountingPending,
} from "./fill-accounting-pending";
import {
	type AlgorithmExposureRow,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
} from "./order-ledger.types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

type PendingEvidence = {
	marker: unknown;
	orderId: string | null;
	clientOrderId: string;
	mode: string;
	shares: number;
	cost: number;
	limit: string | null;
};

// The order receipt is cumulative. Only the remaining shares at the bid
// limit consume provisional headroom. Never add them to authenticated loss.
function pendingReservation(
	row: PendingEvidence,
	account: string,
	market: string,
	token: string | null,
) {
	const m = parseFillAccountingPending(row.marker);
	const tolerance = FILL_ACCOUNTING_QUANTITY_TOLERANCE;
	if (
		!m ||
		m.quantityConflict ||
		m.matchedShares === null ||
		m.limitPrice === null ||
		m.billingAccountId !== account ||
		m.orderId !== row.orderId ||
		m.clientOrderId !== row.clientOrderId ||
		m.mode !== row.mode ||
		m.tokenId !== token ||
		m.conditionId !== market.replace(/^prediction-market:polymarket:/, "") ||
		(row.limit !== null && Number(row.limit) !== m.limitPrice) ||
		!Number.isFinite(row.shares) ||
		row.shares < 0 ||
		row.shares > m.matchedShares + tolerance ||
		!Number.isFinite(row.cost) ||
		row.cost < 0 ||
		row.shares > 0 !== row.cost > 0 ||
		row.cost > row.shares * m.limitPrice + tolerance
	)
		throw new Error("maker_pending_accounting_unavailable");
	return Math.max(0, m.matchedShares - row.shares) * m.limitPrice;
}

/** Existing tenant and maker readers share this aggregation with the scoped read. */
export async function algorithmExposureSinceImpl(
	db: Pick<Transaction, "select">,
	billingAccountId: string,
	args: { algorithm_id: string; since: Date; reserveUnidentified?: boolean },
	conditionId?: string,
): Promise<AlgorithmExposureRow[]> {
	const inWindow = gte(polyCopyTradeFills.createdAt, args.since);
	const windowFilter = args.reserveUnidentified
		? sql`filter (where ${inWindow})`
		: sql``;
	const cost = sql`CASE
      WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
      ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
    END`;
	const executedUsdc = sql<string>`COALESCE(SUM(${cost}) ${windowFilter},0)`;
	const executedShares = sql<string>`COALESCE(SUM(COALESCE(${polyCopyTradeFills.shares}, 0)) ${windowFilter}, 0)`;
	const tokenId = sql<
		string | null
	>`${polyCopyTradeFills.attributes}->>'token_id'`;
	const prefix = "prediction-market:polymarket:";
	const conditionPredicate =
		conditionId === undefined
			? undefined
			: sql`
		lower(CASE WHEN left(${polyCopyTradeFills.marketId}, ${prefix.length}) = ${prefix}
			THEN substring(${polyCopyTradeFills.marketId} from ${prefix.length + 1}::int)
			ELSE ${polyCopyTradeFills.marketId} END) = lower(${conditionId})`;
	// Keep the signed, fill-only condition read unchanged. Only the maker
	// risk reader includes pending evidence in the same statement snapshot.
	const pending = sql<PendingEvidence[] | null>`jsonb_agg(jsonb_build_object(
        'marker',${polyCopyTradeFills.attributes}->'fill_accounting_pending',
        'orderId',${polyCopyTradeFills.orderId},'clientOrderId',${polyCopyTradeFills.clientOrderId},
        'mode',${polyCopyTradeFills.mode},'shares',coalesce(${polyCopyTradeFills.shares},0),
        'cost',${cost},'limit',${polyCopyTradeFills.attributes}->>'limit_price'
    )) filter (where ${pendingFillAccounting})`;
	const reserved = sql<string>`COALESCE(SUM(CASE WHEN ${unidentifiedLiveOrder} then ${intendedReservation} else 0 end), 0)`;
	const query = db
		.select({
			marketId: polyCopyTradeFills.marketId,
			tokenId,
			executedShares,
			executedUsdc,
			...(args.reserveUnidentified ? { reserved, pending } : {}),
		})
		.from(polyCopyTradeFills)
		.where(
			and(
				eq(polyCopyTradeFills.billingAccountId, billingAccountId),
				eq(polyCopyTradeFills.algorithmId, args.algorithm_id),
				args.reserveUnidentified
					? sql`(${inWindow} or ${unidentifiedLiveOrder} or ${pendingFillAccounting})`
					: gte(polyCopyTradeFills.createdAt, args.since),
				conditionPredicate,
			),
		)
		.groupBy(polyCopyTradeFills.marketId, tokenId)
		.having(
			args.reserveUnidentified
				? sql`${executedShares} > 0 or ${reserved} > 0 or bool_or(${pendingFillAccounting})`
				: sql`${executedShares} > 0`,
		);
	const rows: Array<{
		marketId: string;
		tokenId: string | null;
		executedShares: string;
		executedUsdc: string;
		reserved?: string;
		pending?: PendingEvidence[] | null;
	}> = await (conditionId === undefined
		? query
		: query.orderBy(polyCopyTradeFills.marketId, tokenId).limit(17));
	return rows.map((row) => {
		const reservedUsd = (row.pending ?? []).reduce(
			(sum, entry) =>
				sum +
				pendingReservation(entry, billingAccountId, row.marketId, row.tokenId),
			Number(row.reserved ?? 0),
		);
		if (!Number.isFinite(reservedUsd) || reservedUsd < 0)
			throw new Error("maker_pending_accounting_unavailable");
		return {
			...(reservedUsd > 0 ? { unidentified_usdc: reservedUsd } : {}),
			market_id: row.marketId,
			token_id: row.tokenId,
			executed_shares: Number(row.executedShares),
			executed_usdc: Number(row.executedUsdc),
		};
	});
}

/** Read at most 17 groups so the authorized caller can refuse overflow. */
export function readMakerConditionExposure(
	tx: Transaction,
	args: { billingAccountId: string; conditionId: string; since: Date },
): Promise<AlgorithmExposureRow[]> {
	return algorithmExposureSinceImpl(
		tx,
		args.billingAccountId,
		{
			algorithm_id: SELF_MANAGED_QUOTE_ALGORITHM_ID,
			since: args.since,
		},
		args.conditionId,
	);
}
