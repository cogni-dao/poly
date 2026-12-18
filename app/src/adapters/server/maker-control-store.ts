// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";
import {
	MAKER_CONTROL_READ_TIMEOUT_MS,
	type MakerControlKey,
	type MakerControlObservation,
	type MakerControlRecord,
	type MakerControlSlateWrite,
	type MakerLossStop,
} from "@/shared/maker-control";

function controlTimestamp(value: string | Date): Date {
	const date = value instanceof Date ? value : new Date(value);
	if (!Number.isFinite(date.getTime()))
		throw new Error("Invalid maker control timestamp");
	return date;
}

type PendingOperation<T> = Promise<T> & {
	cancel?: () => unknown;
	state?: { pid?: number | null } | null;
	active?: boolean;
};

function isActiveBackendQuery(pending: PendingOperation<unknown>): boolean {
	// postgres@3.4.9 sets q.state and q.active = true only inside execute() for the active
	// backend query. Cancelling while connecting (state unset) strands sockets in
	// queues.connecting until max_lifetime; cancelling pipelined sent queries (active false)
	// hits the connection.js sent-shift overwrite bug.
	return Boolean(pending.state && pending.active);
}

function operationTimeoutError(): Error & { code: string } {
	return Object.assign(new Error("canceling statement due to user request"), {
		code: "57014",
	});
}

/** Service-role runtime port. Account API writes use the authorized tenant transaction. */
export function createMakerControlStore(db: Database, readDb: Database = db) {
	const inFlight = new Map<string, PendingOperation<unknown>>();

	const runBoundedOperation = async <T>(
		key: string,
		start: () => PendingOperation<T>,
	): Promise<T> => {
		let pending = inFlight.get(key) as PendingOperation<T> | undefined;
		if (!pending) {
			pending = start();
			inFlight.set(key, pending);
			// Attach both handlers once so post-timeout driver errors never emit
			// UnhandledPromiseRejection, and only evict if this instance still owns key.
			void pending.then(
				() => {
					if (inFlight.get(key) === pending) inFlight.delete(key);
				},
				() => {
					if (inFlight.get(key) === pending) inFlight.delete(key);
				},
			);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				if (isActiveBackendQuery(pending)) {
					if (inFlight.get(key) === pending) inFlight.delete(key);
					void Promise.resolve(pending.cancel?.()).catch(() => {});
				}
				reject(operationTimeoutError());
			}, MAKER_CONTROL_READ_TIMEOUT_MS);
		});
		try {
			return await Promise.race([pending, deadline]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	return {
		async getControl(
			billingAccountId: string,
			environment: string,
			algorithmId: string,
		) {
			const rows = await runBoundedOperation(
				`getControl:${JSON.stringify([billingAccountId, environment, algorithmId])}`,
				() =>
					readDb.$client`select desired_enabled, revision from poly_algorithm_controls where billing_account_id = ${billingAccountId} and environment = ${environment} and algorithm_id = ${algorithmId}` as unknown as PendingOperation<
						Array<{ desired_enabled: number; revision: number }>
					>,
			);
			const row = rows[0] as
				| { desired_enabled: number; revision: number }
				| undefined;
			return row
				? { desiredEnabled: row.desired_enabled === 1, revision: row.revision }
				: null;
		},
		async listMakerControls(
			environment: string,
		): Promise<MakerControlRecord[]> {
			const rows = await runBoundedOperation(
				`listMakerControls:${environment}`,
				() =>
					readDb.$client`select c.billing_account_id, c.environment, c.algorithm_id, c.desired_enabled, c.revision, c.config, c.risk_start, c.updated_at,
          case when o.halt_reason is not null then jsonb_build_object(
            'reason', o.halt_reason, 'riskStartMs', o.halt_risk_start_ms, 'lossBudgetUsd', o.halt_loss_budget_usd,
            'nightStartMs', o.halt_night_start_ms, 'nightLossStopUsd', o.halt_night_loss_stop_usd
          ) end as loss_stop
          from poly_algorithm_controls c left join poly_algorithm_observations o
            using (billing_account_id, environment, algorithm_id)
          where c.algorithm_id = 'poly.market-maker.two-sided' and c.environment = ${environment} order by c.updated_at desc limit 101` as unknown as PendingOperation<
						unknown[]
					>,
			);
			return (
				rows as unknown as Array<{
					billing_account_id: string;
					environment: string;
					algorithm_id: string;
					desired_enabled: number;
					revision: number;
					config: unknown;
					risk_start: string | Date;
					updated_at: string | Date;
					loss_stop: MakerLossStop | null;
				}>
			)
				.slice(0, 100)
				.map((row) => ({
					billingAccountId: row.billing_account_id,
					environment: row.environment,
					algorithmId: row.algorithm_id,
					desiredEnabled: row.desired_enabled === 1,
					revision: row.revision,
					config: row.config,
					riskStart: controlTimestamp(row.risk_start),
					updatedAt: controlTimestamp(row.updated_at),
					lossStop: row.loss_stop,
				}));
		},
		/** A late observer cannot clear a newer stop. Never touch the heartbeat on conflict. */
		async changeLossStop(
			control: MakerControlRecord,
			previous: MakerLossStop | null,
			next: MakerLossStop | null,
			leaderEpoch: number,
			buildSha: string,
		) {
			const started = performance.now();
			// Include both sides of the transition. A timed-out caller may only
			// rejoin its own write while the database resolves the transaction.
			const key = JSON.stringify([
				"lossStop",
				control.billingAccountId,
				control.environment,
				control.algorithmId,
				control.revision,
				previous,
				next,
			]);
			await runBoundedOperation(key, () =>
				db.transaction(async (tx) => {
					// Reject queued work after a busy writer recovers. No external
					// calls or retry sleeps while holding the service connection.
					if (performance.now() - started >= MAKER_CONTROL_READ_TIMEOUT_MS)
						throw new Error("maker_loss_stop_timeout");
					await tx.execute(sql`set local lock_timeout = '1s'`);
					await tx.execute(sql`set local statement_timeout = '2500ms'`);
					const rows =
						await tx.execute(sql`insert into poly_algorithm_observations as o
        (billing_account_id,environment,algorithm_id,observed_revision,leader_epoch,build_sha,stop_status,observed_at,
         halt_reason,halt_revision,halt_risk_start_ms,halt_loss_budget_usd,halt_night_start_ms,halt_night_loss_stop_usd)
        select billing_account_id,environment,algorithm_id,revision,${leaderEpoch},${buildSha},'UNCONFIRMED',now(),
          ${next?.reason ?? null},${control.revision},${next?.riskStartMs ?? null},
          ${next?.lossBudgetUsd ?? null},${next?.nightStartMs ?? null},${next?.nightLossStopUsd ?? null}
        from poly_algorithm_controls
        where billing_account_id=${control.billingAccountId} and environment=${control.environment}
          and algorithm_id=${control.algorithmId} and revision=${control.revision}
        for share
        on conflict (billing_account_id,environment,algorithm_id) do update set
          halt_reason=excluded.halt_reason, halt_revision=excluded.halt_revision,
          halt_risk_start_ms=excluded.halt_risk_start_ms, halt_loss_budget_usd=excluded.halt_loss_budget_usd,
          halt_night_start_ms=excluded.halt_night_start_ms, halt_night_loss_stop_usd=excluded.halt_night_loss_stop_usd
        where o.observed_revision <= excluded.observed_revision
          and (o.halt_reason,o.halt_risk_start_ms,o.halt_loss_budget_usd,o.halt_night_start_ms,o.halt_night_loss_stop_usd)
          is not distinct from (${previous?.reason ?? null}::text,${previous?.riskStartMs ?? null}::bigint,
            ${previous?.lossBudgetUsd ?? null}::float8,${previous?.nightStartMs ?? null}::bigint,${previous?.nightLossStopUsd ?? null}::float8)
        returning 1`);
					if (rows.length) return;
					// A lost acknowledgment can make an exact retry fail the prior-value
					// comparison. Verify on the writer, without issuing a second update.
					const confirmed =
						await tx.execute(sql`select 1 from poly_algorithm_controls c
          join poly_algorithm_observations o using (billing_account_id,environment,algorithm_id)
          where c.billing_account_id=${control.billingAccountId} and c.environment=${control.environment}
            and c.algorithm_id=${control.algorithmId} and c.revision=${control.revision}
            and o.observed_revision <= c.revision and o.halt_revision = c.revision
            and (o.halt_reason,o.halt_risk_start_ms,o.halt_loss_budget_usd,o.halt_night_start_ms,o.halt_night_loss_stop_usd)
            is not distinct from (${next?.reason ?? null}::text,${next?.riskStartMs ?? null}::bigint,
              ${next?.lossBudgetUsd ?? null}::float8,${next?.nightStartMs ?? null}::bigint,${next?.nightLossStopUsd ?? null}::float8)`);
					if (!confirmed.length) throw new Error("maker_loss_stop_fenced");
				}),
			);
		},
		async setObservation(
			key: MakerControlKey,
			observation: MakerControlObservation,
		) {
			const observedAtIso = observation.observedAt.toISOString();
			await db.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, stop_status, observed_at)
        select billing_account_id, environment, algorithm_id, revision, ${observation.leaderEpoch}, ${observation.buildSha}, ${observation.stopStatus}, ${observedAtIso}::timestamptz
        from poly_algorithm_controls where billing_account_id = ${key.billingAccountId} and environment = ${key.environment} and algorithm_id = ${key.algorithmId} and revision = ${observation.observedRevision}
        on conflict (billing_account_id, environment, algorithm_id) do update set observed_revision = excluded.observed_revision, leader_epoch = excluded.leader_epoch, build_sha = excluded.build_sha, stop_status = excluded.stop_status, observed_at = excluded.observed_at
        where poly_algorithm_observations.observed_revision <= excluded.observed_revision and poly_algorithm_observations.observed_at <= excluded.observed_at`);
		},
		async setObservationSlate(
			key: MakerControlKey,
			write: MakerControlSlateWrite,
		): Promise<boolean> {
			const updated = await db.execute(sql`update poly_algorithm_observations
        set slate = ${JSON.stringify(write.slate)}::jsonb, slate_digest = ${write.slateDigest}
        where billing_account_id = ${key.billingAccountId}
          and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId}
          and observed_revision = ${write.observedRevision}
          and slate_digest is distinct from ${write.slateDigest}
        returning 1 as updated`);
			return Array.isArray(updated) && updated.length > 0;
		},
	};
}
