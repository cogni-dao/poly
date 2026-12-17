// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { stripLegacyMarketMakerRisk } from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";

export type MakerControlKey = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
};

export type MakerControlObservation = {
	observedRevision: number;
	leaderEpoch: number;
	buildSha: string;
	stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
	observedAt: Date;
};

export type MakerControlSlateWrite = {
	observedRevision: number;
	slateDigest: string;
	slate: Record<string, unknown>;
};

export type MakerControlRecord = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	desiredEnabled: boolean;
	revision: number;
	config: unknown;
	riskStart: Date;
	updatedAt: Date;
};

function controlTimestamp(value: string | Date): Date {
	const date = value instanceof Date ? value : new Date(value);
	if (!Number.isFinite(date.getTime()))
		throw new Error("Invalid maker control timestamp");
	return date;
}

export const MAKER_CONTROL_READ_TIMEOUT_MS = 2_500;

type PendingRead<T> = Promise<T> & {
	cancel?: () => unknown;
	state?: { pid?: number | null } | null;
	active?: boolean;
};

function isActiveBackendQuery(pending: PendingRead<unknown>): boolean {
	// postgres@3.4.9 sets q.state and q.active = true only inside execute() for the active
	// backend query. Cancelling while connecting (state unset) strands sockets in
	// queues.connecting until max_lifetime; cancelling pipelined sent queries (active false)
	// hits the connection.js sent-shift overwrite bug.
	return Boolean(pending.state && pending.active);
}

function readTimeoutError(): Error & { code: string } {
	return Object.assign(new Error("canceling statement due to user request"), {
		code: "57014",
	});
}

/** Service-role runtime port. Account API writes use the authorized tenant transaction. */
export function createMakerControlStore(db: Database, readDb: Database = db) {
	const inFlight = new Map<string, PendingRead<unknown>>();

	const runBoundedRead = async <T>(
		key: string,
		start: () => PendingRead<T>,
	): Promise<T> => {
		let pending = inFlight.get(key) as PendingRead<T> | undefined;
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
				reject(readTimeoutError());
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
			const rows = await runBoundedRead(
				`getControl:${JSON.stringify([billingAccountId, environment, algorithmId])}`,
				() =>
					readDb.$client`select desired_enabled, revision from poly_algorithm_controls where billing_account_id = ${billingAccountId} and environment = ${environment} and algorithm_id = ${algorithmId}` as unknown as PendingRead<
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
			const rows = await runBoundedRead(
				`listMakerControls:${environment}`,
				() =>
					readDb.$client`select billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start, updated_at from poly_algorithm_controls where algorithm_id = 'poly.market-maker.two-sided' and environment = ${environment} order by updated_at desc limit 101` as unknown as PendingRead<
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
				}>
			)
				.slice(0, 100)
				.map((row) => ({
					billingAccountId: row.billing_account_id,
					environment: row.environment,
					algorithmId: row.algorithm_id,
					desiredEnabled: row.desired_enabled === 1,
					revision: row.revision,
					config: stripLegacyMarketMakerRisk(row.config),
					riskStart: controlTimestamp(row.risk_start),
					updatedAt: controlTimestamp(row.updated_at),
				}));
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
