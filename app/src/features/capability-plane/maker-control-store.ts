// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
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

/** Service-role runtime port. Account API writes use the authorized tenant transaction. */
export function createMakerControlStore(db: Database) {
	return {
		async getControl(
			billingAccountId: string,
			environment: string,
			algorithmId: string,
		) {
			const rows = await db.execute(
				sql`select desired_enabled, revision from poly_algorithm_controls where billing_account_id = ${billingAccountId} and environment = ${environment} and algorithm_id = ${algorithmId}`,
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
			const pending = db.$client`select billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start, updated_at from poly_algorithm_controls where algorithm_id = 'poly.market-maker.two-sided' and environment = ${environment} order by updated_at desc limit 101`;
			// postgres.js 3.4.9 cancel removes a queued query or sends a native cancel request for an active one (src/index.js cancel).
			const timer = setTimeout(() => {
				void Promise.resolve(pending.cancel()).catch(() => {});
			}, 2_500);
			let rows: Awaited<typeof pending>;
			try {
				rows = await pending;
			} finally {
				clearTimeout(timer);
			}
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
					config: row.config,
					riskStart: controlTimestamp(row.risk_start),
					updatedAt: controlTimestamp(row.updated_at),
				}));
		},
		async setObservation(
			key: MakerControlKey,
			observation: MakerControlObservation,
		) {
			await db.transaction(async (tx) => {
				await tx.execute(sql`set local statement_timeout = '500ms'`);
				const heartbeat =
					await tx.execute(sql`update poly_algorithm_observations o set observed_at = ${observation.observedAt.toISOString()}::timestamptz
                    where o.billing_account_id = ${key.billingAccountId} and o.environment = ${key.environment} and o.algorithm_id = ${key.algorithmId}
                    and o.observed_revision = ${observation.observedRevision} and o.leader_epoch = ${observation.leaderEpoch} and o.build_sha = ${observation.buildSha} and o.stop_status = ${observation.stopStatus} and o.observed_at <= ${observation.observedAt.toISOString()}::timestamptz
                    and exists (select 1 from poly_algorithm_controls c where c.billing_account_id=o.billing_account_id and c.environment=o.environment and c.algorithm_id=o.algorithm_id and c.revision=${observation.observedRevision}) returning o.billing_account_id`);
				if (heartbeat.length) return;
				await tx.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, stop_status, observed_at)
        select billing_account_id, environment, algorithm_id, revision, ${observation.leaderEpoch}, ${observation.buildSha}, ${observation.stopStatus}, ${observation.observedAt.toISOString()}::timestamptz
        from poly_algorithm_controls where billing_account_id = ${key.billingAccountId} and environment = ${key.environment} and algorithm_id = ${key.algorithmId} and revision = ${observation.observedRevision}
        on conflict (billing_account_id, environment, algorithm_id) do update set observed_revision = excluded.observed_revision, leader_epoch = excluded.leader_epoch, build_sha = excluded.build_sha, stop_status = excluded.stop_status, observed_at = excluded.observed_at
        where poly_algorithm_observations.observed_revision <= excluded.observed_revision and poly_algorithm_observations.observed_at <= excluded.observed_at`);
			});
		},
	};
}
