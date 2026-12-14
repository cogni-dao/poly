// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	MarketMakerControlPolicySchema,
	type polyAccountReadAlgorithmsOperation,
	type polyAccountWriteAlgorithmsOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import {
	algorithmIdForSizingKind,
	hashCanonical,
} from "@/features/copy-trade/algorithm-registry";
import {
	type CopySetupReadBinding,
	getCopySetupForAccount,
} from "@/features/wallet-analysis/server/copy-setup-read";
import type { AccountReadHandler } from "./execute-account-read";
import type { AccountWriteHandler } from "./execute-account-write";

type ReadOutput = z.infer<typeof polyAccountReadAlgorithmsOperation.output>;
type WriteInput = z.infer<typeof polyAccountWriteAlgorithmsOperation.input>;
type WriteOutput = z.infer<typeof polyAccountWriteAlgorithmsOperation.output>;

function requestHash(input: Record<string, unknown>): string {
	const { idempotency_key: _ignored, ...rest } = input;
	return hashCanonical(rest);
}

export const algorithmInventoryHandler =
	(
		binding: CopySetupReadBinding,
		environment: string,
	): AccountReadHandler<unknown, ReadOutput> =>
	async (tx, _input, accountId) => {
		const rows = await tx.execute(
			sql`select c.*, o.observed_revision, o.leader_epoch, o.build_sha, o.stop_status, o.observed_at from poly_algorithm_controls c left join poly_algorithm_observations o on o.billing_account_id=c.billing_account_id and o.environment=c.environment and o.algorithm_id=c.algorithm_id where c.billing_account_id=${accountId} and c.environment=${environment} order by c.algorithm_id limit 101`,
		);
		const rawRows = rows as unknown as Array<{
			environment: string;
			algorithm_id: string;
			desired_enabled: number;
			revision: number;
			config: unknown;
			risk_start: string | Date | null;
			observed_revision: number | null;
			leader_epoch: number | null;
			build_sha: string | null;
			stop_status: string | null;
			observed_at: string | Date | null;
		}>;
		const truncated = rawRows.length > 100;
		const algorithms: ReadOutput["algorithms"] = rawRows
			.slice(0, 100)
			.map((row) => {
				const parsedPolicy = MarketMakerControlPolicySchema.safeParse(
					row.config,
				);
				const time = row.observed_at
					? new Date(row.observed_at).getTime()
					: Number.NaN;
				const riskStartTime = row.risk_start
					? new Date(row.risk_start).getTime()
					: Number.NaN;
				const now = Date.now();
				const reason: NonNullable<
					ReadOutput["algorithms"][number]["observation"]
				>["availabilityReason"] =
					row.observed_revision === null ||
					row.leader_epoch === null ||
					row.build_sha === null ||
					!Number.isFinite(time) ||
					row.stop_status === null
						? "missing"
						: row.observed_revision !== row.revision
							? "revision_mismatch"
							: time > now
								? "future_timestamp"
								: now - time >= 10_000
									? "stale"
									: !(row.desired_enabled === 1
												? row.stop_status === "ENABLED"
												: row.desired_enabled === 0 &&
													(row.stop_status === "STOPPED" ||
														row.stop_status === "STOPPING"))
										? "unconfirmed"
										: null;
				return {
					assignmentId: `market-maker:${row.environment}`,
					algorithmId: row.algorithm_id,
					desiredEnabled:
						row.desired_enabled === 1
							? true
							: row.desired_enabled === 0
								? false
								: null,
					revision: row.revision,
					configStatus: parsedPolicy.success
						? ("available" as const)
						: ("unavailable" as const),
					effectiveConfig: parsedPolicy.success
						? (parsedPolicy.data as Record<string, unknown>)
						: null,
					riskStartMs: Number.isFinite(riskStartTime) ? riskStartTime : null,
					observation: {
						observedRevision: row.observed_revision,
						leaderEpoch: row.leader_epoch,
						buildSha: row.build_sha,
						status: row.stop_status,
						observedAt: Number.isFinite(time)
							? new Date(time).toISOString()
							: null,
						freshUntil: Number.isFinite(time)
							? new Date(time + 10_000).toISOString()
							: null,
						availabilityReason: reason,
					},
					stopObservedAt: Number.isFinite(time)
						? new Date(time).toISOString()
						: null,
					stopStatus:
						row.desired_enabled === 1
							? null
							: row.desired_enabled !== 0
								? ("unavailable" as const)
								: reason !== null
									? ("unavailable" as const)
									: row.stop_status === "STOPPED"
										? ("confirmed" as const)
										: row.stop_status === "STOPPING"
											? ("confirming" as const)
											: ("unavailable" as const),
				};
			});
		const copy = await getCopySetupForAccount(tx, accountId, binding);
		const copies: ReadOutput["algorithms"] = (copy?.targets ?? []).map(
			(target) => ({
				assignmentId: `copy:${target.target_id}`,
				algorithmId: algorithmIdForSizingKind(target.policy.effective_kind),
				desiredEnabled: target.active,
				revision: null,
				configStatus: "available",
				effectiveConfig: target.policy,
				riskStartMs: null,
				stopStatus: null,
				stopObservedAt: null,
				observation: null,
			}),
		);
		return {
			billing_account_id: accountId,
			environment,
			algorithms: [...algorithms, ...copies],
			complete: !truncated && !copy?.targets_truncated,
		};
	};

export const createAlgorithmApplyHandler =
	(
		environment: string | undefined,
	): AccountWriteHandler<WriteInput, WriteOutput> =>
	async (tx, input, context) => {
		if (!environment) throw new Error("deploy_environment_missing");
		const { accountId, principalId, access } = context;

		const priorRows = await tx.execute(
			sql`select request, result from poly_algorithm_commands where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and idempotency_key=${input.idempotency_key}`,
		);
		const prior = (
			priorRows as unknown as Array<{
				request: Record<string, unknown>;
				result: WriteOutput;
			}>
		)[0];
		if (prior) {
			return requestHash(prior.request) ===
				requestHash(input as unknown as Record<string, unknown>)
				? {
						status: "ok",
						data: {
							revision: prior.result.revision,
							status: prior.result.status,
						},
					}
				: {
						status: "conflict",
						code: "idempotency_conflict",
						message: "Key was used for another request",
					};
		}

		const rows = await tx.execute(
			sql`select c.environment, c.revision, c.desired_enabled, c.config, c.risk_start, o.observed_revision, o.stop_status, (o.observed_at >= now() - interval '10 seconds' and o.observed_at <= now()) as observation_fresh, exists (select 1 from poly_wallet_connections w where w.billing_account_id=c.billing_account_id and w.revoked_at is null) as has_wallet_connection from poly_algorithm_controls c left join poly_algorithm_observations o on o.billing_account_id=c.billing_account_id and o.environment=c.environment and o.algorithm_id=c.algorithm_id where c.billing_account_id=${accountId} and c.algorithm_id=${input.algorithm_id} and c.environment=${environment} limit 1 for update of c`,
		);
		const control = (
			rows as unknown as Array<{
				environment: string;
				revision: number;
				desired_enabled: number;
				config: unknown;
				risk_start: string | Date;
				observed_revision: number | null;
				stop_status: string | null;
				observation_fresh: boolean | null;
				has_wallet_connection: boolean;
			}>
		)[0];

		if (input.action === "configure") {
			if (input.expected_revision === 0) {
				if (control)
					return {
						status: "conflict",
						code: "revision_conflict",
						message: "Refresh the algorithm settings before changing them",
					};
				const riskStart = new Date(input.canary_start_ms ?? Date.now());
				const inserted = await tx.execute(
					sql`insert into poly_algorithm_controls (billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start) values (${accountId}, ${environment}, ${input.algorithm_id}, 0, 1, ${JSON.stringify(input.config)}::jsonb, ${riskStart.toISOString()}::timestamptz) on conflict (billing_account_id, environment, algorithm_id) do nothing returning revision`,
				);
				if (inserted.length !== 1)
					return {
						status: "conflict",
						code: "revision_conflict",
						message: "Refresh the algorithm settings before changing them",
					};
				const result: WriteOutput = { revision: 1, status: "accepted" };
				await tx.execute(
					sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${access.grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: 0, configured: false }, after: { enabled: false, revision: 1, configured: true } })}::jsonb)`,
				);
				return { status: "ok", data: result };
			}
			if (!control) return { status: "not_found" };
			if (control.revision !== input.expected_revision)
				return {
					status: "conflict",
					code: "revision_conflict",
					message: "Refresh the algorithm settings before changing them",
				};
			if (control.desired_enabled !== 0)
				return {
					status: "conflict",
					code: "already_enabled",
					message: "Disable the algorithm before updating configuration",
				};
			if (
				control.observed_revision !== null &&
				(control.observed_revision !== control.revision ||
					control.stop_status !== "STOPPED")
			)
				return {
					status: "conflict",
					code: "stop_unconfirmed",
					message: "Wait for confirmed stop before updating configuration",
				};
			const wasConfigured = MarketMakerControlPolicySchema.safeParse(
				control.config,
			).success;
			const existingRiskStart = new Date(control.risk_start);
			if (
				wasConfigured &&
				input.canary_start_ms !== undefined &&
				input.canary_start_ms !== existingRiskStart.getTime()
			)
				return {
					status: "conflict",
					code: "risk_start_immutable",
					message: "Risk start epoch cannot be altered after configuration",
				};
			const nextRiskStart =
				!wasConfigured && input.canary_start_ms !== undefined
					? new Date(input.canary_start_ms)
					: existingRiskStart;
			const revision = control.revision + 1;
			await tx.execute(
				sql`update poly_algorithm_controls set config=${JSON.stringify(input.config)}::jsonb, risk_start=${nextRiskStart.toISOString()}::timestamptz, revision=${revision}, updated_at=now() where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and revision=${control.revision}`,
			);
			const result: WriteOutput = { revision, status: "accepted" };
			await tx.execute(
				sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${access.grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: control.revision, configured: wasConfigured }, after: { enabled: false, revision, configured: true } })}::jsonb)`,
			);
			return { status: "ok", data: result };
		}

		if (input.action === "disable") {
			if (input.expected_revision === 0) {
				if (control)
					return {
						status: "conflict",
						code: "revision_conflict",
						message: "Refresh the algorithm settings before changing them",
					};
				const inserted = await tx.execute(
					sql`insert into poly_algorithm_controls (billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start) values (${accountId}, ${environment}, ${input.algorithm_id}, 0, 1, '{}'::jsonb, now()) on conflict (billing_account_id, environment, algorithm_id) do nothing returning revision`,
				);
				if (inserted.length !== 1)
					return {
						status: "conflict",
						code: "revision_conflict",
						message: "Refresh the algorithm settings before changing them",
					};
				const result: WriteOutput = { revision: 1, status: "accepted" };
				await tx.execute(
					sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${access.grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: 0, configured: false }, after: { enabled: false, revision: 1, configured: false } })}::jsonb)`,
				);
				return { status: "ok", data: result };
			}
			if (!control) return { status: "not_found" };
			if (control.revision !== input.expected_revision)
				return {
					status: "conflict",
					code: "revision_conflict",
					message: "Refresh the algorithm settings before changing them",
				};
			const revision = control.revision + 1;
			await tx.execute(
				sql`update poly_algorithm_controls set desired_enabled=0, revision=${revision}, updated_at=now() where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and revision=${control.revision}`,
			);
			const result: WriteOutput = { revision, status: "accepted" };
			await tx.execute(
				sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${access.grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: control.desired_enabled === 1, revision: control.revision }, after: { enabled: false, revision } })}::jsonb)`,
			);
			return { status: "ok", data: result };
		}

		// action === "enable"
		if (!control) return { status: "not_found" };
		if (control.revision !== input.expected_revision)
			return {
				status: "conflict",
				code: "revision_conflict",
				message: "Refresh the algorithm settings before changing them",
			};
		if (control.desired_enabled !== 0)
			return {
				status: "conflict",
				code: "already_enabled",
				message: "Algorithm is already enabled",
			};
		if (!control.has_wallet_connection)
			return {
				status: "conflict",
				code: "wallet_connection_missing",
				message: "Connect an active trading wallet before enabling",
			};
		if (!MarketMakerControlPolicySchema.safeParse(control.config).success)
			return {
				status: "conflict",
				code: "config_invalid",
				message: "Configure a valid policy before enabling",
			};
		if (
			control.observed_revision !== control.revision ||
			control.stop_status !== "STOPPED"
		)
			return {
				status: "conflict",
				code: "stop_unconfirmed",
				message: "Wait for confirmed stop before enabling",
			};
		if (!control.observation_fresh)
			return {
				status: "conflict",
				code: "observation_stale",
				message: "Stop observation is stale; wait for leader heartbeat",
			};
		const revision = control.revision + 1;
		await tx.execute(
			sql`update poly_algorithm_controls set desired_enabled=1, revision=${revision}, updated_at=now() where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and revision=${control.revision}`,
		);
		const result: WriteOutput = { revision, status: "accepted" };
		await tx.execute(
			sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${access.grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: control.revision }, after: { enabled: true, revision } })}::jsonb)`,
		);
		return { status: "ok", data: result };
	};

export const algorithmApplyHandler = createAlgorithmApplyHandler(undefined);
