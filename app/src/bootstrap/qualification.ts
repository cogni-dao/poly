// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Composition of existing authorized executor, RLS ledger and bounded helper observations. */
import { createAppDbClient, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import { PolymarketAdapter } from "@cogni/poly-market-provider/adapters/polymarket";
import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { getContainer } from "@/bootstrap/container";
import { createPaperCompanionTransport } from "@/bootstrap/qualification-companion";
import { QualificationError } from "@/features/deploy-qualification/challenge";
import {
	classifyDbConnectFailure,
	classifyReachFailure,
	classifyReachResponse,
} from "@/features/deploy-qualification/failure-code";
import { assertQualificationFixture } from "@/features/deploy-qualification/fixture-access";
import type { QualificationFixture } from "@/features/deploy-qualification/fixtures";
import {
	createQualificationIntentSelector,
	observePaperCompanion,
	type QualificationDependencies,
} from "@/features/deploy-qualification/service";
import {
	createExecutionVenueResolver,
	createPaperVenue,
} from "@/features/paper-accounts";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { serverEnv } from "@/shared/env";
import { isDbCapacityError } from "@/shared/observability/db-capacity-error";

// One transient app-role backend per process, including concurrent capability replays.
// Real budget (bug.5093): the app role is CONNECTION LIMIT 2 on candidate-a/preview
// (operator profile dedicated-high-throughput-v1), NOT 4. Blue's pool holds up to 1, so a
// green process may hold exactly ONE app backend while qualifying: this one. The container
// app pool (DB_POOL_MAX default 1) is lazy and idle-closes after 2s (drizzle.client.ts),
// and a non-leader green never starts background jobs, so it holds none at rest; the
// qualification backend is the only one green opens. There is zero slack, so a refusal (SQLSTATE 53300) while the first
// connection is being established is retried until shortly before the action deadline
// (blue's transient backend or a just-closed prior qualification backend releases), then
// surfaces as qualification_db_budget_exhausted (see the route), never a generic failure.
let qualificationConnectionInUse = false;

// A qualification that timed out after its claim leaves the dedicated fixture target's active
// row behind. The partial unique index one_open_per_market (account, target, market) then
// rejects EVERY later release's claim on the same market, so each park re-parks the next one.
// Only another operation's row older than the 60s reservation validity is superseded.
const STALE_QUALIFICATION_MS = 60_000;

const CAPACITY_RETRY_DELAY_MS = 250;
// Leave room for the route to publish a bounded 503 before the 19s deadline fires.
const CAPACITY_RETRY_RESERVE_MS = 2000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	});
}

export function resolveQualificationDependencies(
	fixture: QualificationFixture,
	sidecarUrl: string,
	signal: AbortSignal,
	deadlineAt: number,
): QualificationDependencies & { dispose(): Promise<void> } {
	signal.throwIfAborted();
	const container = getContainer();
	const remaining = Math.floor(deadlineAt - Date.now());
	if (remaining <= 0) throw new QualificationError("qualification_timeout");
	// postgres-js begin()/reserve() do not expose cancellation while waiting for a
	// shared pool. Own ONE app-role connection for this authenticated action; abort
	// closes only this handle, including connection/BEGIN waits and blocked queries.
	if (qualificationConnectionInUse)
		throw new QualificationError("qualification_busy");
	const db = createAppDbClient(serverEnv().DATABASE_URL, {
		max: 1,
		connectTimeoutSeconds: Math.max(1, Math.min(10, remaining / 1000)),
		statementTimeoutMs: remaining,
	});
	qualificationConnectionInUse = true;
	const lifetime = { signal, deadlineAt };
	const actor = userActor(toUserId(fixture.ownerId));
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= db.$client.end({ timeout: 0 }).finally(() => {
			qualificationConnectionInUse = false;
		});
		return closing;
	};
	const abort = () => {
		// dispose() still owns the same close promise, including its failure.
		// An abort listener must not create a second unhandled rejection chain.
		void close().catch(() => {});
	};
	signal.addEventListener("abort", abort, { once: true });
	const scoped = async <T>(
		fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
	): Promise<T> => {
		for (;;) {
			signal.throwIfAborted();
			let entered = false;
			try {
				return await withTenantScope(
					db,
					actor,
					(tx) => {
						entered = true;
						return fn(tx);
					},
					lifetime,
				);
			} catch (error) {
				// Only a refusal before the body ran (connection establishment) is
				// retried; the single owned backend can't be refused once established.
				if (entered) throw error;
				if (
					!isDbCapacityError(error) ||
					Date.now() + CAPACITY_RETRY_DELAY_MS >=
						deadlineAt - CAPACITY_RETRY_RESERVE_MS
				)
					// bug.5298: a connect failure here names the database in the timeline.
					throw classifyDbConnectFailure(error);
				await pause(CAPACITY_RETRY_DELAY_MS, signal);
			}
		}
	};
	const resolveExecutionVenue = (accountId: string) =>
		scoped((tx) => createExecutionVenueResolver({ db: tx })(accountId));
	const paperVenue = {
		resolveAccount: (accountId: string) =>
			scoped((tx) => createPaperVenue({ db: tx }).resolveAccount(accountId)),
		authorizeIntent: (
			accountId: string,
			intent: Parameters<
				ReturnType<typeof createPaperVenue>["authorizeIntent"]
			>[1],
		) =>
			scoped((tx) =>
				createPaperVenue({ db: tx }).authorizeIntent(accountId, intent),
			),
	};
	const ledger = createOrderLedger({
		db,
		makerReadConcurrency: 1,
		readDb: db,
		hotDb: db,
		appDb: db,
		logger: container.log,
		resolveExecutionMode: resolveExecutionVenue,
		tenantLifetime: lifetime,
	}).forTenant({
		billing_account_id: fixture.accountId,
		created_by_user_id: fixture.ownerId,
	});
	const executor = () =>
		container.getBoundedPaperExecutor(fixture.accountId, signal, {
			paperActionDeadlineAt: deadlineAt,
			resolveExecutionVenue,
			paperVenue,
		});
	let executorPromise: ReturnType<typeof executor> | undefined;
	const getExecutor = () => {
		executorPromise ??= executor();
		return executorPromise;
	};
	const companionTransport = createPaperCompanionTransport(
		sidecarUrl,
		deadlineAt,
		() => new QualificationError("qualification_timeout"),
	);
	return {
		dispose: async () => {
			signal.removeEventListener("abort", abort);
			await close();
		},
		fixture,
		now: () => new Date(),
		checkFixture: () =>
			scoped((tx) => assertQualificationFixture(tx, fixture, new Date())),
		helper: (requestSignal, readiness) =>
			observePaperCompanion(companionTransport, readiness, requestSignal),
		selectIntent: createQualificationIntentSelector(async (requestSignal) => {
			// Real discovery through the action-owned native adapter and dispatch fence.
			return new PolymarketAdapter({
				signal: requestSignal,
				fetchImpl: (url, init) => {
					requestSignal.throwIfAborted();
					if (Date.now() >= deadlineAt)
						throw new QualificationError("qualification_timeout");
					// bug.5298: transport failures and non-2xx answers name venue discovery.
					return Promise.resolve(fetch(url, init)).then(
						(response) => classifyReachResponse(response, "discovery"),
						(error: unknown) => {
							throw classifyReachFailure(error, "discovery");
						},
					);
				},
			}).listMarkets({ activeOnly: true, limit: 20 });
		}),
		claim: async (intent, ids, observedAt) => {
			await scoped((tx) =>
				tx
					.update(polyCopyTradeFills)
					.set({
						status: "canceled",
						updatedAt: new Date(),
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify({ reason: "qualification_superseded" })}::jsonb`,
					})
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, fixture.accountId),
							eq(polyCopyTradeFills.targetId, ids.targetId),
							ne(polyCopyTradeFills.fillId, ids.fillId),
							inArray(polyCopyTradeFills.status, [
								"pending",
								"open",
								"partial",
							]),
							lt(
								polyCopyTradeFills.createdAt,
								new Date(Date.now() - STALE_QUALIFICATION_MS),
							),
						),
					),
			);
			return ledger.claimPending({
				target_id: ids.targetId,
				fill_id: ids.fillId,
				observed_at: observedAt,
				intent,
			});
		},
		load: (ids) => ledger.readOperation(ids.targetId, ids.fillId),
		place: async (intent) => (await getExecutor()).placeIntent(intent),
		cancel: async (orderId) => (await getExecutor()).cancelOrder(orderId),
		getOrder: async (orderId) => (await getExecutor()).getOrder(orderId),
		save: (receipt, ids) =>
			ledger.markReceipt(ids.targetId, ids.fillId, receipt),
	};
}
