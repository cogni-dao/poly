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
	nonExecutionProven,
} from "@/shared/db/order-ledger-predicates";
import {
	type AlgorithmExposureRow,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
} from "./order-ledger.types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Existing tenant and maker readers share this aggregation with the scoped read. */
export async function algorithmExposureSinceImpl(
	db: Pick<Transaction, "select">,
	billingAccountId: string,
	args: { algorithm_id: string; since: Date; reserveUnidentified?: boolean },
	conditionId?: string,
): Promise<AlgorithmExposureRow[]> {
	const executedUsdc = sql<string>`COALESCE(SUM(CASE
      WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
      ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
    END), 0)`;
	const executedShares = sql<string>`COALESCE(SUM(COALESCE(${polyCopyTradeFills.shares}, 0)), 0)`;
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
	// risk reader also reserves a live submission with no venue response.
	const reserved = sql<string>`COALESCE(SUM(CASE WHEN ${polyCopyTradeFills.mode}='live'
		and ${polyCopyTradeFills.status}='pending' and ${polyCopyTradeFills.orderId} is null
		and not coalesce(${nonExecutionProven}, false) then ${intendedReservation} else 0 end), 0)`;
	const query = db
		.select({
			marketId: polyCopyTradeFills.marketId,
			tokenId,
			executedShares,
			executedUsdc,
			...(args.reserveUnidentified ? { reserved } : {}),
		})
		.from(polyCopyTradeFills)
		.where(
			and(
				eq(polyCopyTradeFills.billingAccountId, billingAccountId),
				eq(polyCopyTradeFills.algorithmId, args.algorithm_id),
				gte(polyCopyTradeFills.createdAt, args.since),
				conditionPredicate,
			),
		)
		.groupBy(polyCopyTradeFills.marketId, tokenId)
		.having(
			args.reserveUnidentified
				? sql`${executedShares} > 0 or ${reserved} > 0`
				: sql`${executedShares} > 0`,
		);
	const rows: Array<{
		marketId: string;
		tokenId: string | null;
		executedShares: string;
		executedUsdc: string;
		reserved?: string;
	}> = await (conditionId === undefined
		? query
		: query.orderBy(polyCopyTradeFills.marketId, tokenId).limit(17));
	return rows.map((row) => ({
		...(row.reserved !== undefined && Number(row.reserved) > 0
			? { unidentified_usdc: Number(row.reserved) }
			: {}),
		market_id: row.marketId,
		token_id: row.tokenId,
		executed_shares: Number(row.executedShares),
		executed_usdc: Number(row.executedUsdc),
	}));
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
