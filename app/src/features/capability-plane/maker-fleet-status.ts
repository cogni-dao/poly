// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/maker-fleet-status`
 * Purpose: `poly.fleet-status.v1` (task.1791071233): the maker status of every account a
 *   principal can read, in one fixed schema. The fleet route and the graph tool both call it.
 * Scope: Orchestration only. It lists accounts, then loops the per-account capability through
 *   `executeAccountRead`, so each account gets its own transaction, `authorize()` and terminal
 *   event. It holds no query of its own beyond the account list and no authorization.
 * Invariants:
 *   - LIST_THEN_CLOSE: the account list runs in its own short tenant transaction that closes
 *     before the loop starts (ONE_CONNECTION_AT_A_TIME: the app pool may hold one connection).
 *   - SEQUENTIAL: accounts are read one after another.
 *   - BOUNDED: at most POLY_FLEET_STATUS_MAX_ACCOUNTS accounts; a total deadline checked
 *     BETWEEN accounts, after the previous account's transaction has closed.
 *   - NO_ACCOUNT_DROPPED: every readable account is in `accounts` or in `skipped` with a reason
 *     (no_maker_control, disabled_over_24h, denied, failed, deadline, over_account_cap).
 *   - ACCOUNT_LIST_FROM_GRANTS: the list is `resolveSubjectAccountId`, the same set the
 *     account-read tool shows. Nobody types it.
 * Side-effects: IO (one short list transaction, then one transaction per account).
 * Links: work/items/task.1791071233
 * @public
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import {
	ACCOUNT_READ_SCOPE,
	POLY_FLEET_STATUS_DEADLINE_MS,
	POLY_FLEET_STATUS_DISABLED_GRACE_MS,
	POLY_FLEET_STATUS_MAX_ACCOUNTS,
	type PolyFleetSkipReason,
	type PolyFleetStatus,
	type PolyFleetStatusQuery,
	PolyFleetStatusSchema,
	type PolyMakerStatus,
	polyAccountReadMakerStatusOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";

import { resolveSubjectAccountId } from "@/features/agent-grants/authorization";
import type { RequestContext } from "@/shared/observability";

import {
	type AccountReadOutcome,
	executeAccountRead,
} from "./execute-account-read";
import { ACCOUNT_READ_TERMINAL_EVENTS } from "./handlers";
import {
	type MakerStatusDeps,
	makerStatusAccountReadHandler,
	makerStatusCache,
	makerStatusExtra,
} from "./maker-status-handler";

const MINUTE_MS = 60_000;

export type MakerFleetStatusDeps = {
	/** App-role handle; never service-role (NO_PRIVILEGED_TRANSPORT). */
	db: Database;
	ctx: RequestContext;
	principalId: string;
	environment: string;
	/** The serving pod's `APP_BUILD_SHA`. */
	servedBuild: string | null;
	/** Inventory handler and net P&L read, as the per-account handler takes them. */
	status: MakerStatusDeps;
	/** Test seams. */
	now?: () => number;
	execute?: typeof executeAccountRead;
	listAccounts?: (
		db: Database,
		principalId: string,
	) => Promise<{ accountIds: string[]; dbNow: Date }>;
};

/** The account list and the database time, in its own short transaction. */
async function listReadableAccounts(
	db: Database,
	principalId: string,
): Promise<{ accountIds: string[]; dbNow: Date }> {
	return withTenantScope(db, userActor(toUserId(principalId)), async (tx) => {
		const subject = await resolveSubjectAccountId(tx, {
			principalId,
			requiredScope: ACCOUNT_READ_SCOPE,
		});
		const [clock] = (await tx.execute(
			sql`select now() as t`,
		)) as unknown as Array<{ t: string | Date }>;
		const accountIds =
			subject.kind === "resolved"
				? [subject.accountId]
				: subject.kind === "ambiguous"
					? [...subject.accountIds]
					: [];
		return { accountIds, dbNow: new Date(clock?.t ?? Number.NaN) };
	});
}

export async function runMakerFleetStatus(
	deps: MakerFleetStatusDeps,
	query: PolyFleetStatusQuery,
): Promise<PolyFleetStatus> {
	const now = deps.now ?? Date.now;
	const execute = deps.execute ?? executeAccountRead;
	const startedAt = now();

	const listed = await (deps.listAccounts ?? listReadableAccounts)(
		deps.db,
		deps.principalId,
	);
	const readAtMs = listed.dbNow.getTime();
	if (!Number.isFinite(readAtMs)) throw new Error("database_time_unavailable");
	const toMs = Math.floor(readAtMs / MINUTE_MS) * MINUTE_MS;

	const accountIds = [...new Set(listed.accountIds)].sort();
	const accounts: PolyFleetStatus["accounts"] = [];
	const skipped: PolyFleetStatus["skipped"] = [];
	const skip = (id: string, reason: PolyFleetSkipReason) =>
		skipped.push({ billing_account_id: id, reason });

	const handler = makerStatusAccountReadHandler(deps.status);
	const cache = makerStatusCache(now);
	const eventName =
		ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMakerStatusOperation.id];

	for (const [index, accountId] of accountIds.entries()) {
		if (index >= POLY_FLEET_STATUS_MAX_ACCOUNTS) {
			skip(accountId, "over_account_cap");
			continue;
		}
		// Between accounts: the previous account's transaction has closed.
		if (now() - startedAt >= POLY_FLEET_STATUS_DEADLINE_MS) {
			skip(accountId, "deadline");
			continue;
		}
		let outcome: AccountReadOutcome<PolyMakerStatus>;
		try {
			outcome = (await execute({
				db: deps.db,
				ctx: deps.ctx,
				operation: polyAccountReadMakerStatusOperation,
				principalId: deps.principalId,
				rawInput: {
					billing_account_id: accountId,
					window_minutes: query.window_minutes,
				},
				eventName,
				handler,
				cache,
				extra: makerStatusExtra,
			})) as AccountReadOutcome<PolyMakerStatus>;
		} catch {
			skip(accountId, "failed");
			continue;
		}
		if (outcome.status === "denied" || outcome.status === "not_found") {
			skip(accountId, "denied");
			continue;
		}
		if (outcome.status !== "ok") {
			skip(accountId, "failed");
			continue;
		}
		const status = outcome.data;
		const algorithm = status.algorithm;
		if (!algorithm || algorithm.control_state === "unknown") {
			skip(accountId, "failed");
		} else if (algorithm.control_state === "absent") {
			skip(accountId, "no_maker_control");
		} else if (algorithm.control_state === "disabled") {
			const changedMs = algorithm.control_updated_at
				? Date.parse(algorithm.control_updated_at)
				: Number.NaN;
			if (!Number.isFinite(changedMs)) skip(accountId, "failed");
			else if (readAtMs - changedMs > POLY_FLEET_STATUS_DISABLED_GRACE_MS)
				skip(accountId, "disabled_over_24h");
			else accounts.push(status);
		} else {
			accounts.push(status);
		}
	}

	// SAME_BYTES: the route and the graph tool both return this parsed value.
	return PolyFleetStatusSchema.parse({
		schema: "poly.fleet-status.v1",
		environment: deps.environment,
		served_build: deps.servedBuild,
		read_at: new Date(readAtMs).toISOString(),
		window: {
			from: new Date(toMs - query.window_minutes * MINUTE_MS).toISOString(),
			to: new Date(toMs).toISOString(),
		},
		accounts,
		skipped,
	});
}
