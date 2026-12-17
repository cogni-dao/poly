// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/algorithm-net-pnl-node-ai-reader`
 * Purpose: The database-bound reader behind `poly.algorithm-net-pnl@1`: one call of the
 *   capability `poly.account.algorithm-net-pnl.v1` through `executeAccountRead` as the
 *   seeded internal principal `node-ai` (task.1791071044).
 * Scope: One capability call. No formula, no venue call.
 * Invariants:
 *   - METRIC_READS_NEED_A_GRANT: the read runs on the APP role as `node-ai`. Without an
 *     unrevoked `account:read` grant from the account owner, `authorize()` denies and the
 *     reader says `authority_unavailable`. Never a service-role read.
 *   - NO_PRIVILEGED_TRANSPORT: the same executor and handler as the delegated route.
 * Side-effects: DB reads (app role), logging.
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design
 * @internal
 */

import type { Database } from "@cogni/db-client";
import { polyAccountReadAlgorithmNetPnlOperation } from "@cogni/poly-node-contracts";
import type { Logger } from "pino";

import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	algorithmNetPnlAccountReadHandler,
	algorithmNetPnlExtra,
	executeAccountRead,
} from "@/features/capability-plane";

import { isStatementTimeoutError } from "@/features/wallet-analysis/server/slice-failure";
import type { RequestContext } from "@/shared/observability";

import type { AlgorithmNetPnlReader } from "./capabilities/algorithm-net-pnl-calculator";
import { NODE_AI_PRINCIPAL_ID } from "./capabilities/market-delta-node-ai-reader";

export function createNodeAiAlgorithmNetPnlReader(deps: {
	/** The APP-role handle; never the service handle. */
	db: () => Database;
	log: Logger;
	ctx?: RequestContext;
}): AlgorithmNetPnlReader {
	// Cache only validated aggregates, after the executor authorizes each request.
	const entries = new Map<
		string,
		{
			at: number;
			data: typeof polyAccountReadAlgorithmNetPnlOperation.output._output;
		}
	>();
	const ttl = 2 * 60_000;
	const maxEntries = 256;
	const keyOf = (input: {
		billing_account_id: string;
		algorithm_id: string;
		window_start: string;
		window_end: string;
		include_markets?: boolean | undefined;
	}) =>
		JSON.stringify([
			input.billing_account_id,
			input.algorithm_id,
			input.include_markets === true,
			new Date(input.window_start).toISOString(),
			new Date(input.window_end).toISOString(),
		]);
	return async (request) => {
		let stagedKey: string | null = null;
		let timedOut = false;
		const outcome = await executeAccountRead({
			db: deps.db(),
			ctx: {
				log: deps.log,
				reqId: deps.ctx?.reqId ?? crypto.randomUUID(),
				traceId: deps.ctx?.traceId ?? crypto.randomUUID(),
				routeId: deps.ctx?.routeId ?? "metric.poly.algorithm-net-pnl@1",
				clock: deps.ctx?.clock ?? { now: () => new Date().toISOString() },
			},
			operation: polyAccountReadAlgorithmNetPnlOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: request.billingAccountId,
				algorithm_id: request.algorithmId,
				window_start: request.windowStart,
				window_end: request.windowEnd,
				include_markets: request.includeMarkets,
			},
			eventName:
				ACCOUNT_READ_TERMINAL_EVENTS[
					polyAccountReadAlgorithmNetPnlOperation.id
				],
			handler: algorithmNetPnlAccountReadHandler,
			cache: {
				lookup: async (input) => {
					if (input.include_markets) return null;
					const key = keyOf(input);
					const entry = entries.get(key);
					if (!entry) return null;
					if (Date.now() - entry.at >= ttl) {
						entries.delete(key);
						return null;
					}
					return entry.data;
				},
				store: async (input) => {
					if (input.include_markets) return;
					// Publication waits for transaction completion and executor output validation.
					stagedKey = keyOf(input);
				},
			},
			extra: algorithmNetPnlExtra,
			classifyError: (error) => {
				timedOut = isStatementTimeoutError(error);
				return undefined;
			},
		});
		if (outcome.status === "denied" || outcome.status === "not_found") {
			return { status: "authority_unavailable" };
		}
		if (outcome.status !== "ok")
			return { status: timedOut ? "timeout" : "failed" };
		if (stagedKey !== null) {
			for (const [key, entry] of entries)
				if (Date.now() - entry.at >= ttl) entries.delete(key);
			entries.delete(stagedKey);
			if (entries.size >= maxEntries)
				entries.delete(entries.keys().next().value as string);
			entries.set(stagedKey, { at: Date.now(), data: outcome.data });
		}
		return { status: "ok", aggregate: outcome.data };
	};
}
