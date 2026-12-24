// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin/node-ai-maker-reads`
 * Purpose: The `node-ai` reads the production twin needs (task.1791071152, hub atom
 *   `production-twin`): one account's maker row through `poly.account.algorithms.v1`, turned into
 *   the runtime facts of its version key and its policy hash; and the account's latest maker
 *   command, read under the commands table's `account:read` RLS.
 * Scope: Reads only. No write, no formula.
 * Invariants:
 *   - METRIC_READS_NEED_A_GRANT: both reads run on the APP role as `node-ai`; without the owner's
 *     `account:read` grant the capability denies and RLS hides every command row.
 *   - CONFIG_HASH_IS_THE_ENTRY_CONFIG: the entry config is resolved with the account's own venue,
 *     exactly as the quote lane resolves it (`resolveMarketMakerEntryConfig`).
 * Side-effects: DB reads (app role), logging.
 * Links: https://poly.cognidao.org/knowledge/production-twin, https://poly.cognidao.org/knowledge/capability-plane-contract
 * @internal
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import {
	MARKET_MAKER_ALGORITHM_ID,
	MarketMakerControlPolicySchema,
	type PolyAccountAlgorithmsResponse,
	polyAccountReadAlgorithmsOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { Logger } from "pino";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import { resolveMarketMakerEntryConfig } from "@/bootstrap/jobs/market-maker-quote.job";
import {
	type MakerRunningFacts,
	makerFollowedPolicyHash,
	makerPolicyHash,
	type Sha256Text,
	TWIN_FOLLOW_KEY_PREFIX,
	type TwinLastCommand,
} from "@/features/algorithms/market-maker/twin";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	algorithmImplementationRevision,
	executeAccountRead,
} from "@/features/capability-plane";
import { algorithmInventoryHandler } from "@/features/capability-plane/algorithm-control-handler";

export type MakerRow = PolyAccountAlgorithmsResponse["algorithms"][number];

export interface MakerSideRead {
	readonly venue: "live" | "paper";
	readonly row: MakerRow & { readonly revision: number };
	readonly facts: MakerRunningFacts;
	readonly policy: Readonly<Record<string, unknown>> | null;
	readonly policyHash: Sha256Text | null;
	readonly followedPolicyHash: Sha256Text | null;
}

export type MakerSideResult =
	| { readonly status: "ok"; readonly side: MakerSideRead }
	| { readonly status: "no_control" }
	| { readonly status: "authority_unavailable" }
	| { readonly status: "failed"; readonly reason: string };

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

/** Pure: the version-key facts and policy hash of one maker row on one venue. */
export function makerSideOf(
	row: MakerRow & { readonly revision: number },
	venue: "live" | "paper",
): MakerSideRead {
	const parsed = MarketMakerControlPolicySchema.safeParse(row.effectiveConfig);
	const policy = parsed.success
		? (row.effectiveConfig as Record<string, unknown>)
		: null;
	const entryConfig = parsed.success
		? resolveMarketMakerEntryConfig(
				parsed.data.config,
				parsed.data.market,
				parsed.data.maxMarkets,
				venue,
			)
		: null;
	const o = row.observation;
	return {
		venue,
		row,
		policy,
		policyHash: makerPolicyHash(policy),
		followedPolicyHash: makerFollowedPolicyHash(policy),
		facts: {
			algorithmId: row.algorithmId,
			revision: row.revision,
			desiredEnabled: row.desiredEnabled,
			entryConfig,
			observation: o
				? {
						observedRevision: o.observedRevision,
						status: o.status,
						availabilityReason: o.availabilityReason,
						plannerDigest: o.plannerDigest ?? null,
					}
				: null,
		},
	};
}

export function createNodeAiMakerReads(deps: {
	/** The APP-role handle; never the service handle. */
	readonly db: () => Database;
	readonly log: Logger;
	readonly environment: string;
	readonly buildSha: string | undefined;
	readonly resolveVenue: (
		billingAccountId: string,
	) => Promise<"live" | "paper">;
}) {
	const ctx = (routeId: string) => ({
		log: deps.log,
		reqId: crypto.randomUUID(),
		traceId: crypto.randomUUID(),
		routeId,
		clock: { now: () => new Date().toISOString() },
	});

	const readSide = async (
		billingAccountId: string,
		routeId: string,
	): Promise<MakerSideResult> => {
		const outcome = await executeAccountRead({
			db: deps.db(),
			ctx: ctx(routeId),
			operation: polyAccountReadAlgorithmsOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: { billing_account_id: billingAccountId },
			eventName:
				ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadAlgorithmsOperation.id],
			handler: algorithmInventoryHandler(
				{
					resolveEffectiveKind: sizingPolicyKindForTargetWallet,
					implementationRevision: algorithmImplementationRevision(
						deps.buildSha,
					),
				},
				deps.environment,
			),
		});
		if (outcome.status === "denied" || outcome.status === "not_found")
			return { status: "authority_unavailable" };
		if (outcome.status !== "ok")
			return { status: "failed", reason: `algorithms_${outcome.status}` };
		const row = outcome.data.algorithms.find(
			(a) => a.algorithmId === MARKET_MAKER_ALGORITHM_ID,
		);
		if (!row || row.revision === null) return { status: "no_control" };
		let venue: "live" | "paper";
		try {
			venue = await deps.resolveVenue(billingAccountId);
		} catch {
			return { status: "failed", reason: "venue_unavailable" };
		}
		return {
			status: "ok",
			side: makerSideOf({ ...row, revision: row.revision }, venue),
		};
	};

	/** The account's latest maker command, or null when there is none. */
	const readLastCommand = async (
		billingAccountId: string,
	): Promise<TwinLastCommand | null> => {
		const rows = await withTenantScope(
			deps.db(),
			userActor(toUserId(NODE_AI_PRINCIPAL_ID)),
			async (tx) =>
				rowsOf<{
					actor_id: string;
					idempotency_key: string;
					action: string | null;
				}>(
					await tx.execute(sql`
						SELECT actor_id, idempotency_key, request->>'action' AS action
						FROM poly_algorithm_commands
						WHERE billing_account_id = ${billingAccountId}
							AND environment = ${deps.environment}
							AND algorithm_id = ${MARKET_MAKER_ALGORITHM_ID}
						ORDER BY created_at DESC
						LIMIT 1
					`),
				),
		);
		const last = rows[0];
		if (!last) return null;
		return {
			actorIsFollower:
				last.actor_id === NODE_AI_PRINCIPAL_ID &&
				last.idempotency_key.startsWith(TWIN_FOLLOW_KEY_PREFIX),
			action: last.action,
			idempotencyKey: last.idempotency_key,
		};
	};

	return { readSide, readLastCommand };
}

export type NodeAiMakerReads = ReturnType<typeof createNodeAiMakerReads>;
