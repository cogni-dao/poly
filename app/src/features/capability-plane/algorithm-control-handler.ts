// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	polyAccountReadAlgorithmsOperation,
	polyAccountWriteAlgorithmsOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { algorithmIdForSizingKind } from "@/features/copy-trade/algorithm-registry";
import {
	type CopySetupReadBinding,
	getCopySetupForAccount,
} from "@/features/wallet-analysis/server/copy-setup-read";
import type { AccountReadHandler } from "./execute-account-read";
import type { AccountWriteHandler } from "./execute-account-write";
import { makerPolicyApproval } from "./maker-policy-approval";

type ReadOutput = z.infer<typeof polyAccountReadAlgorithmsOperation.output>;
type WriteInput = z.infer<typeof polyAccountWriteAlgorithmsOperation.input>;
type WriteOutput = z.infer<typeof polyAccountWriteAlgorithmsOperation.output>;

export const algorithmInventoryHandler =
	(
		binding: CopySetupReadBinding,
		environment: string,
		coverage: {
			known: boolean;
			makerPolicies: readonly {
				accountId: string;
				config: unknown;
				riskStart: Date;
			}[];
			lateSettleAccount: string | null;
		},
	): AccountReadHandler<unknown, ReadOutput> =>
	async (tx, _input, accountId) => {
		const policy = coverage.makerPolicies.find(
			(item) => item.accountId === accountId,
		);
		const expected = JSON.stringify({
			policy: policy?.config ?? null,
			seedVersion: 1,
			approval: makerPolicyApproval(environment),
		});
		const rows = await tx.execute(
			sql`select c.*, (c.config = ${expected}::jsonb and c.risk_start = ${(policy?.riskStart ?? new Date(0)).toISOString()}::timestamptz) as policy_valid, o.observed_revision, o.leader_epoch, o.build_sha, o.stop_status, o.observed_at from poly_algorithm_controls c left join poly_algorithm_observations o on o.billing_account_id=c.billing_account_id and o.environment=c.environment and o.algorithm_id=c.algorithm_id where c.billing_account_id=${accountId} and c.environment=${environment} limit 100`,
		);
		const algorithms = (
			rows as unknown as Array<{
				environment: string;
				algorithm_id: string;
				desired_enabled: number;
				revision: number;
				config: Record<string, unknown>;
				policy_valid: boolean;
				observed_revision: number | null;
				leader_epoch: number | null;
				build_sha: string | null;
				stop_status: string | null;
				observed_at: Date | null;
			}>
		).map((row) => {
			const time = row.observed_at ? new Date(row.observed_at).getTime() : NaN;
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
				configStatus: row.policy_valid
					? ("available" as const)
					: ("unavailable" as const),
				effectiveConfig: row.policy_valid ? row.config : null,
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
				stopObservedAt:
					row.observed_at &&
					Number.isFinite(new Date(row.observed_at).getTime())
						? new Date(row.observed_at).toISOString()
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
				stopStatus: null,
				stopObservedAt: null,
				observation: null,
			}),
		);
		// Source coverage is separate from runtime health and wallet-grant availability.
		const makerExpected = Boolean(policy);
		const makerComplete = makerExpected
			? algorithms.length === 1 && algorithms[0]?.configStatus === "available"
			: algorithms.length === 0;
		const lateSettleComplete = coverage.lateSettleAccount !== accountId;
		return {
			billing_account_id: accountId,
			environment,
			algorithms: [...algorithms, ...copies],
			complete:
				coverage.known &&
				makerComplete &&
				lateSettleComplete &&
				!copy?.targets_truncated,
		};
	};

export const createAlgorithmApplyHandler =
	(
		approved?: {
			accountId: string;
			config: unknown;
			riskStart: Date;
		},
		environment = "candidate-a",
	): AccountWriteHandler<WriteInput, WriteOutput> =>
	async (tx, input, context) => {
		const { accountId, principalId, access } = context;
		const rows = await tx.execute(
			sql`select * from poly_algorithm_controls where billing_account_id=${accountId} and algorithm_id=${input.algorithm_id} and environment=${environment} limit 1 for update`,
		);
		const controls = rows as unknown as Array<{
			environment: string;
			revision: number;
			desired_enabled: number;
		}>;
		if (controls.length !== 1) return { status: "not_found" };
		const control = controls[0];
		if (!control) return { status: "not_found" };
		const priorRows = await tx.execute(
			sql`select request, result from poly_algorithm_commands where billing_account_id=${accountId} and environment=${control.environment} and algorithm_id=${input.algorithm_id} and idempotency_key=${input.idempotency_key}`,
		);
		const prior = (
			priorRows as unknown as Array<{
				request: WriteInput;
				result: WriteOutput;
			}>
		)[0];
		if (prior)
			return prior.request.billing_account_id === input.billing_account_id &&
				prior.request.algorithm_id === input.algorithm_id &&
				prior.request.action === input.action &&
				prior.request.expected_revision === input.expected_revision &&
				prior.request.idempotency_key === input.idempotency_key
				? { status: "ok", data: prior.result }
				: {
						status: "conflict",
						code: "idempotency_conflict",
						message: "Key was used for another request",
					};
		if (control.revision !== input.expected_revision)
			return {
				status: "conflict",
				code: "revision_conflict",
				message: "Refresh the algorithm settings before changing them",
			};
		if (input.action === "enable") {
			if (
				!approved ||
				(control.environment !== "candidate-a" &&
					control.environment !== "local") ||
				approved.accountId !== accountId
			)
				return {
					status: "conflict",
					code: "enable_unavailable",
					message: "Enablement requires policy approval",
				};
			const expected = JSON.stringify({
				policy: approved.config,
				seedVersion: 1,
				approval: makerPolicyApproval(environment),
			});
			const checks = await tx.execute(
				sql`select (config = ${expected}::jsonb and risk_start = ${approved.riskStart.toISOString()}::timestamptz and desired_enabled = 0 and exists (select 1 from poly_algorithm_observations o where o.billing_account_id=poly_algorithm_controls.billing_account_id and o.environment=poly_algorithm_controls.environment and o.algorithm_id=poly_algorithm_controls.algorithm_id and o.observed_revision=poly_algorithm_controls.revision and o.stop_status='STOPPED' and o.observed_at >= now() - interval '10 seconds' and o.observed_at <= now())) as approved from poly_algorithm_controls where billing_account_id=${accountId} and environment=${control.environment} and algorithm_id=${input.algorithm_id}`,
			);
			if (!(checks[0] as { approved: boolean } | undefined)?.approved)
				return {
					status: "conflict",
					code: "policy_mismatch",
					message: "Saved policy is not the approved policy",
				};
		}
		const revision = control.revision + 1;
		await tx.execute(
			sql`update poly_algorithm_controls set desired_enabled=${input.action === "enable" ? 1 : 0}, revision=${revision}, updated_at=now() where billing_account_id=${accountId} and environment=${control.environment} and algorithm_id=${input.algorithm_id} and revision=${control.revision}`,
		);
		const result: WriteOutput = { revision, status: "accepted" };
		await tx.execute(
			sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${control.environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${access.grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: control.desired_enabled === 1, revision: control.revision }, after: { enabled: input.action === "enable", revision } })}::jsonb)`,
		);
		return { status: "ok", data: result };
	};

export const algorithmApplyHandler = createAlgorithmApplyHandler();
