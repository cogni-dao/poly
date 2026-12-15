// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/maker-quant-node-ai-reader`
 * Purpose: Database-bound reader for the scheduled 1-2h production maker review
 *   (`story.5043` Task B). Runs `withTenantScope` on `appDb` as `NODE_AI_PRINCIPAL_ID`
 *   to discover the production maker account (`poly_wallet_connections` joined to
 *   `poly_algorithm_controls`, `LIMIT 2`) and reads `poly.account.maker-ledger-snapshot.v1`
 *   and `poly.account.algorithms.v1` through `executeAccountRead`.
 * Scope: Account discovery + capability reads only. No Gamma/Data API HTTP calls.
 * Invariants:
 *   - NODE_AI_APP_ROLE_ONLY: always uses `appDb` + `withTenantScope` as `NODE_AI_PRINCIPAL_ID`.
 *   - AMBIGUOUS_IS_UNAVAILABLE: 0 or >1 reachable maker accounts return `authority_unavailable`.
 *   - NO_PRIVILEGED_TRANSPORT: calls `executeAccountRead`, never service-role reads.
 * Links: story.5043, task.1791071099
 * @internal
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import {
	type PolyAccountAlgorithmsResponse,
	type PolyAccountMakerLedgerSnapshotResponse,
	polyAccountReadAlgorithmsOperation,
	polyAccountReadMakerLedgerSnapshotOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { Logger } from "pino";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	algorithmImplementationRevision,
	executeAccountRead,
	makerLedgerSnapshotAccountReadHandler,
	makerLedgerSnapshotExtra,
} from "@/features/capability-plane";
import { algorithmInventoryHandler } from "@/features/capability-plane/algorithm-control-handler";
import { NODE_AI_PRINCIPAL_ID } from "./market-delta-node-ai-reader";

export interface NodeAiMakerQuantReadRequest {
	readonly environment: string;
	readonly since: string;
	readonly until?: string;
	readonly buildSha?: string;
}

export type NodeAiMakerQuantReadResult =
	| {
			readonly status: "ok";
			readonly accountId: string;
			readonly funderAddress: string;
			readonly snapshot: PolyAccountMakerLedgerSnapshotResponse;
			readonly algorithms: PolyAccountAlgorithmsResponse | null;
			readonly algorithmsStatus: "available" | "unavailable";
			readonly algorithmsReason: string | null;
	  }
	| {
			readonly status: "authority_unavailable";
			readonly reason: string;
	  }
	| {
			readonly status: "failed";
			readonly reason: string;
	  };

export type NodeAiMakerQuantReader = (
	request: NodeAiMakerQuantReadRequest,
) => Promise<NodeAiMakerQuantReadResult>;

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

export function createNodeAiMakerQuantReader(deps: {
	/** The APP-role handle; never the service handle. */
	readonly db: () => Database;
	readonly log: Logger;
}): NodeAiMakerQuantReader {
	return async (request) => {
		const db = deps.db();
		const principal = userActor(toUserId(NODE_AI_PRINCIPAL_ID));
		let candidates: Array<{
			billing_account_id: string;
			funder_address: string;
		}>;
		try {
			candidates = await withTenantScope(db, principal, async (tx) =>
				rowsOf<{ billing_account_id: string; funder_address: string }>(
					await tx.execute(sql`
						SELECT DISTINCT w.billing_account_id, lower(w.funder_address) AS funder_address
						FROM poly_wallet_connections w
						JOIN poly_algorithm_controls c
							ON c.billing_account_id = w.billing_account_id
						WHERE w.kind = 'privy_live'
							AND w.revoked_at IS NULL
							AND NULLIF(w.funder_address, '') IS NOT NULL
							AND c.algorithm_id = 'poly.market-maker.two-sided'
							AND c.environment = ${request.environment}
						LIMIT 2
					`),
				),
			);
		} catch (error) {
			deps.log.warn(
				{ err: error instanceof Error ? error.message : String(error) },
				"maker_quant_reader.account_lookup_failed",
			);
			return { status: "failed", reason: "account_lookup_failed" };
		}

		const [first, ...rest] = candidates;
		if (!first) {
			return {
				status: "authority_unavailable",
				reason: "no_accessible_maker_account",
			};
		}
		if (rest.length > 0) {
			return {
				status: "authority_unavailable",
				reason: "ambiguous_maker_accounts",
			};
		}

		const ctx = {
			log: deps.log,
			reqId: crypto.randomUUID(),
			traceId: crypto.randomUUID(),
			routeId: "quant.maker_review.internal",
			clock: { now: () => new Date().toISOString() },
		};

		const snapshotOutcome = await executeAccountRead({
			db: deps.db(),
			ctx,
			operation: polyAccountReadMakerLedgerSnapshotOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: first.billing_account_id,
				since: request.since,
				...(request.until !== undefined ? { until: request.until } : {}),
			},
			eventName:
				ACCOUNT_READ_TERMINAL_EVENTS[
					polyAccountReadMakerLedgerSnapshotOperation.id
				],
			handler: makerLedgerSnapshotAccountReadHandler(request.environment),
			extra: makerLedgerSnapshotExtra,
		});

		if (
			snapshotOutcome.status === "denied" ||
			snapshotOutcome.status === "not_found"
		) {
			return {
				status: "authority_unavailable",
				reason: "snapshot_read_denied",
			};
		}
		if (snapshotOutcome.status !== "ok") {
			return {
				status: "failed",
				reason: `snapshot_read_${snapshotOutcome.status}`,
			};
		}

		const algorithmsOutcome = await executeAccountRead({
			db: deps.db(),
			ctx: { ...ctx, reqId: crypto.randomUUID() },
			operation: polyAccountReadAlgorithmsOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: first.billing_account_id,
			},
			eventName:
				ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadAlgorithmsOperation.id],
			handler: algorithmInventoryHandler(
				{
					resolveEffectiveKind: sizingPolicyKindForTargetWallet,
					implementationRevision: algorithmImplementationRevision(
						request.buildSha,
					),
				},
				request.environment,
			),
		});

		if (algorithmsOutcome.status === "ok") {
			return {
				status: "ok",
				accountId: first.billing_account_id,
				funderAddress: first.funder_address,
				snapshot: snapshotOutcome.data,
				algorithms: algorithmsOutcome.data,
				algorithmsStatus: "available",
				algorithmsReason: null,
			};
		}

		return {
			status: "ok",
			accountId: first.billing_account_id,
			funderAddress: first.funder_address,
			snapshot: snapshotOutcome.data,
			algorithms: null,
			algorithmsStatus: "unavailable",
			algorithmsReason: `algorithms_${algorithmsOutcome.status}`,
		};
	};
}
