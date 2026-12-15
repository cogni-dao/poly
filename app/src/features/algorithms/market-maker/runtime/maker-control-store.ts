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
export function createMakerControlStore(db: Database, readDb: Database = db) {
	return {
		async getControl(
			billingAccountId: string,
			environment: string,
			algorithmId: string,
		) {
			const pending = readDb.$client`select desired_enabled, revision from poly_algorithm_controls where billing_account_id = ${billingAccountId} and environment = ${environment} and algorithm_id = ${algorithmId}`;
			const timer = setTimeout(() => {
				void Promise.resolve(pending.cancel()).catch(() => {});
			}, 800);
			let rows: Awaited<typeof pending>;
			try {
				rows = await pending;
			} finally {
				clearTimeout(timer);
			}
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
			const pending = readDb.$client`select billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start, updated_at from poly_algorithm_controls where algorithm_id = 'poly.market-maker.two-sided' and environment = ${environment} order by updated_at desc limit 101`;
			// postgres.js 3.4.9 cancel removes a queued query or sends a native cancel request for an active one (src/index.js cancel).
			const timer = setTimeout(() => {
				void Promise.resolve(pending.cancel()).catch(() => {});
			}, 800);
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
			const observedAtIso = observation.observedAt.toISOString();
			await db.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, stop_status, observed_at)
        select billing_account_id, environment, algorithm_id, revision, ${observation.leaderEpoch}, ${observation.buildSha}, ${observation.stopStatus}, ${observedAtIso}::timestamptz
        from poly_algorithm_controls where billing_account_id = ${key.billingAccountId} and environment = ${key.environment} and algorithm_id = ${key.algorithmId} and revision = ${observation.observedRevision}
        on conflict (billing_account_id, environment, algorithm_id) do update set observed_revision = excluded.observed_revision, leader_epoch = excluded.leader_epoch, build_sha = excluded.build_sha, stop_status = excluded.stop_status, observed_at = excluded.observed_at
        where poly_algorithm_observations.observed_revision <= excluded.observed_revision and poly_algorithm_observations.observed_at <= excluded.observed_at`);
		},
	};
}
