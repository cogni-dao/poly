// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/paper-arm-metrics-node-ai-reader`
 * Purpose: The database-bound reader behind `poly.paper-experiment@1` (task.1791071148): one
 *   call of the capability `poly.paper-experiment.arm-metrics.v1` through `executeAccountRead`
 *   as the internal principal `node-ai` on the APP role.
 * Scope: One capability call per arm. No formula, no venue.
 * Invariants:
 *   - METRIC_READS_NEED_A_GRANT: `node-ai` reads an arm only while its owner grants it
 *     `account:read`. Without one, `authorize()` denies and the reader says
 *     `authority_unavailable`. Never a service-role read, never a preview credential.
 *   - NO_PRIVILEGED_TRANSPORT: the same executor and handler as the owner route.
 *   - SEQUENTIAL_APP_POOL: each call takes one app-role connection and releases it; the
 *     calculator runs them one after another (no new pool).
 *   - AUTHORIZE_BEFORE_CACHE: the cache is reached only after the executor allows the read.
 * Side-effects: DB reads (app role), logging.
 * Links: https://poly.cognidao.org/knowledge/paper-metric-publication
 * @internal
 */

import type { Database } from "@cogni/db-client";
import {
	type PolyPaperArmMetricsResponse,
	polyPaperReadArmMetricsOperation,
} from "@cogni/poly-node-contracts";
import type { Logger } from "pino";

import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	executeAccountRead,
	paperArmMetricsAccountReadHandler,
	paperArmMetricsExtra,
} from "@/features/capability-plane";
import { isStatementTimeoutError } from "@/features/wallet-analysis/server/slice-failure";

import { NODE_AI_PRINCIPAL_ID } from "./capabilities/market-delta-node-ai-reader";
import type { PaperExperimentReader } from "./capabilities/paper-experiment-calculator";

export function createNodeAiPaperExperimentReader(deps: {
	/** The APP-role handle; never the service handle. */
	db: () => Database;
	log: Logger;
}): PaperExperimentReader {
	// Cache only validated aggregates, after the executor authorizes each request.
	const entries = new Map<
		string,
		{ at: number; data: PolyPaperArmMetricsResponse }
	>();
	const ttl = 2 * 60_000;
	const maxEntries = 64;
	const keyOf = (input: {
		billing_account_id: string;
		algorithm_id: string;
		window_start: string;
		window_end: string;
	}) =>
		JSON.stringify([
			input.billing_account_id,
			input.algorithm_id,
			new Date(input.window_start).toISOString(),
			new Date(input.window_end).toISOString(),
		]);

	const readArm: PaperExperimentReader["readArm"] = async (request) => {
		let stagedKey: string | null = null;
		let timedOut = false;
		const outcome = await executeAccountRead({
			db: deps.db(),
			ctx: {
				log: deps.log,
				reqId: crypto.randomUUID(),
				traceId: crypto.randomUUID(),
				routeId: "metric.poly.paper-experiment@1",
				clock: { now: () => new Date().toISOString() },
			},
			operation: polyPaperReadArmMetricsOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: request.billingAccountId,
				algorithm_id: request.algorithmId,
				window_start: request.windowStart,
				window_end: request.windowEnd,
			},
			eventName:
				ACCOUNT_READ_TERMINAL_EVENTS[polyPaperReadArmMetricsOperation.id],
			handler: paperArmMetricsAccountReadHandler,
			cache: {
				lookup: async (input) => {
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
					// Published only after the transaction and the executor's output parse.
					stagedKey = keyOf(input);
				},
			},
			extra: paperArmMetricsExtra,
			classifyError: (error) => {
				timedOut = isStatementTimeoutError(error);
				return undefined;
			},
		});
		if (outcome.status === "denied" || outcome.status === "not_found")
			return { status: "authority_unavailable" };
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
		return { status: "ok", data: outcome.data };
	};

	return { readArm };
}
