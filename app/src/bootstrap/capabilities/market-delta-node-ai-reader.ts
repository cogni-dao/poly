// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/market-delta-node-ai-reader`
 * Purpose: The database-bound reader behind the KPI `poly.market-delta@2`: it calls the S3
 *   capability `poly.account.market-deltas.v1` through `executeAccountRead` as the seeded
 *   internal principal `node-ai` (story.5031 S4b).
 * Scope: Wallet-to-account resolution and one capability call. No formula, no Data API call.
 * Invariants:
 *   - METRIC_READS_NEED_A_GRANT: both the wallet lookup and the capability read run on the APP
 *     role as `node-ai`. Without an unrevoked `account:read` grant from the account owner,
 *     RLS shows no wallet connection and `authorize()` denies; either way the reader says
 *     `authority_unavailable`. Never a service-role read.
 *   - ONE_CALCULATOR: the aggregate is the capability's own; this module computes nothing.
 *   - NO_PRIVILEGED_TRANSPORT: the same executor, handler and descriptor as the dashboard.
 *   - AMBIGUOUS_WALLET_IS_UNAVAILABLE: a wallet that more than one reachable account claims is
 *     authority_unavailable, never a guess.
 * Side-effects: DB reads (app role), logging.
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071024
 * @internal
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import {
	type PolyAccountMarketDeltasResponse,
	polyAccountReadMarketDeltasOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { Logger } from "pino";

import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	classifyMarketDeltasError,
	executeAccountRead,
	marketDeltasAccountReadHandler,
	marketDeltasExtra,
} from "@/features/capability-plane";

/** The seeded internal principal (migration 0092). It has no key and sends no access request. */
export const NODE_AI_PRINCIPAL_ID = "00000000-0000-4000-a000-0000000a0001";

export type MarketDeltaAggregateRequest = {
	/** Lowercased funder address of the declared Cogni wallet. */
	wallet: string;
	/** Lowercased copy-target address. */
	target: string;
	windowStart: string;
	windowEnd: string;
	thresholdPct: number;
};

export type MarketDeltaAggregateResult =
	| {
			status: "ok";
			aggregate: NonNullable<PolyAccountMarketDeltasResponse["aggregate"]>;
			freshness: PolyAccountMarketDeltasResponse["freshness"];
	  }
	/** No grant (or no reachable account) for this wallet: the owner must enable node-ai. */
	| { status: "authority_unavailable" }
	| { status: "failed" };

export type MarketDeltaAggregateReader = (
	request: MarketDeltaAggregateRequest,
) => Promise<MarketDeltaAggregateResult>;

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

export function createNodeAiMarketDeltaReader(deps: {
	/** The APP-role handle; never the service handle. */
	db: () => Database;
	log: Logger;
}): MarketDeltaAggregateReader {
	return async (request) => {
		const db = deps.db();
		const principal = userActor(toUserId(NODE_AI_PRINCIPAL_ID));
		let accountIds: string[];
		try {
			accountIds = await withTenantScope(db, principal, async (tx) =>
				rowsOf<{ billing_account_id: string }>(
					await tx.execute(sql`
						SELECT DISTINCT billing_account_id
						FROM poly_wallet_connections
						WHERE lower(funder_address) = ${request.wallet}
							AND kind = 'privy_live'
							AND revoked_at IS NULL
						LIMIT 2
					`),
				).map((row) => row.billing_account_id),
			);
		} catch (error) {
			deps.log.warn(
				{ err: error instanceof Error ? error.message : String(error) },
				"market_delta_reader.wallet_lookup_failed",
			);
			return { status: "failed" };
		}
		const [accountId, ...rest] = accountIds;
		if (!accountId || rest.length > 0)
			return { status: "authority_unavailable" };

		const outcome = await executeAccountRead({
			db: deps.db(),
			ctx: {
				log: deps.log,
				reqId: crypto.randomUUID(),
				traceId: crypto.randomUUID(),
				routeId: "metric.poly.market-delta@2",
				clock: { now: () => new Date().toISOString() },
			},
			operation: polyAccountReadMarketDeltasOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: accountId,
				target_wallet: request.target,
				window_start: request.windowStart,
				window_end: request.windowEnd,
				threshold_pct: String(request.thresholdPct),
				limit: "0",
				include_aggregate: "true",
			},
			eventName:
				ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMarketDeltasOperation.id],
			handler: marketDeltasAccountReadHandler,
			extra: marketDeltasExtra,
			classifyError: classifyMarketDeltasError,
		});
		if (outcome.status === "denied" || outcome.status === "not_found") {
			return { status: "authority_unavailable" };
		}
		if (outcome.status !== "ok" || !outcome.data.aggregate) {
			return { status: "failed" };
		}
		return {
			status: "ok",
			aggregate: outcome.data.aggregate,
			freshness: outcome.data.freshness,
		};
	};
}
