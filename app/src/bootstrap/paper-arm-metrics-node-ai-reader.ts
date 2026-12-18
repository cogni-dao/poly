// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/paper-arm-metrics-node-ai-reader`
 * Purpose: The database-bound reader behind `poly.paper-experiment@1` (task.1791071148): the
 *   publication lookup and the arm read of `poly.paper-experiment.arm-metrics.v1`, both as the
 *   internal principal `node-ai` on the APP role.
 * Scope: One lookup transaction or one capability call per source call. No formula, no venue.
 * Invariants:
 *   - PUBLICATION_AS_CONSENT: `node-ai` reads an arm only while its owner's publication is
 *     live. The lookup sees only live publications naming `node-ai` (RLS); every arm read
 *     authorizes again (`authorize()` → `published`) before the cache.
 *   - NO_PRIVILEGED_TRANSPORT: the same executor and handler as the owner route. Never a
 *     service-role read, never a preview credential.
 *   - SEQUENTIAL_APP_POOL: each call takes one app-role connection and releases it; callers run
 *     them one after another (no new pool).
 *   - ACCOUNT_ID_STAYS_INSIDE: account ids pass from the lookup to the arm read in process and
 *     never reach evidence.
 * Side-effects: DB reads (app role), logging.
 * Links: https://poly.cognidao.org/knowledge/paper-metric-publication
 * @internal
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import {
	type PolyPaperArmMetricsResponse,
	polyPaperExperimentArmMetricsOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { Logger } from "pino";

import {
	executeAccountRead,
	PAPER_ARM_METRICS_TERMINAL_EVENT,
	paperArmMetricsAccountReadHandler,
	paperArmMetricsExtra,
} from "@/features/capability-plane";
import { resolvePaperPublications } from "@/features/paper-accounts";
import { isStatementTimeoutError } from "@/features/wallet-analysis/server/slice-failure";

import type {
	PaperArmReadResult,
	PaperExperimentReader,
	PaperPublicationLookupResult,
} from "./capabilities/paper-experiment-calculator";
import { NODE_AI_PRINCIPAL_ID } from "./capabilities/market-delta-node-ai-reader";

const LOOKUP_STATEMENT_TIMEOUT_MS = 2_000;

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

	const lookup = async (
		publicationIds: readonly string[],
	): Promise<PaperPublicationLookupResult> => {
		try {
			const publications = await withTenantScope(
				deps.db(),
				userActor(toUserId(NODE_AI_PRINCIPAL_ID)),
				async (tx) => {
					await tx.execute(
						sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
					);
					await tx.execute(
						sql.raw(
							`SET LOCAL statement_timeout = ${LOOKUP_STATEMENT_TIMEOUT_MS}`,
						),
					);
					return resolvePaperPublications(tx, publicationIds);
				},
			);
			return { status: "ok", publications };
		} catch (error) {
			return {
				status: isStatementTimeoutError(error) ? "timeout" : "failed",
			};
		}
	};

	const readArm = async (request: {
		billingAccountId: string;
		algorithmId: string;
		windowStart: string;
		windowEnd: string;
	}): Promise<PaperArmReadResult> => {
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
			operation: polyPaperExperimentArmMetricsOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: request.billingAccountId,
				algorithm_id: request.algorithmId,
				window_start: request.windowStart,
				window_end: request.windowEnd,
			},
			eventName: PAPER_ARM_METRICS_TERMINAL_EVENT,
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

	return { lookup, readArm };
}
