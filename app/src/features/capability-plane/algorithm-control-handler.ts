// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared/constants";
import {
	MACRO_PARITY_ALGORITHM_ID,
	MAKER_OBSERVATION_TTL_MS,
	MacroParityControlPolicySchema,
	MarketMakerControlPolicySchema,
	METAR_LOCK_ALGORITHM_ID,
	MetarLockControlPolicySchema,
	PolyAlgorithmSlateSchema,
	type polyAccountReadAlgorithmsOperation,
	type polyAccountWriteAlgorithmsOperation,
	REWARDS_MAKER_ALGORITHM_ID,
	RewardsMakerControlPolicySchema,
	WEATHER_PARITY_ALGORITHM_ID,
	WeatherParityControlPolicySchema,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import { ALGORITHM_DEFINITIONS, hashCanonical } from "@/features/algorithms";
import {
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	resolveMacroParityRankerVersion,
	resolveMarketRankerVersion,
	resolveMetarWeatherRankerVersion,
	resolveRewardsRankerVersion,
	resolveWeatherParityRankerVersion,
} from "@/features/algorithms/selectors";
import { enrolledPaperGrantMatches } from "@/features/paper-accounts/server/experiment-grant";
import type { AccountReadHandler } from "./execute-account-read";
import type { AccountWriteHandler } from "./execute-account-write";

type ReadOutput = z.infer<typeof polyAccountReadAlgorithmsOperation.output>;
type WriteInput = z.infer<typeof polyAccountWriteAlgorithmsOperation.input>;
type WriteOutput = z.infer<typeof polyAccountWriteAlgorithmsOperation.output>;

function requestHash(input: Record<string, unknown>): string {
	const { idempotency_key: _ignored, ...rest } = input;
	return hashCanonical(rest);
}

/** One `poly_algorithm_controls` row left-joined to its observation, as the inventory query returns it. */
export type RawMakerControlRow = {
	environment: string;
	algorithm_id: string;
	desired_enabled: number;
	revision: number;
	config: unknown;
	risk_start: string | Date | null;
	observed_revision: number | null;
	leader_epoch: number | null;
	build_sha: string | null;
	planner_digest?: string | null;
	stop_status: string | null;
	observed_at: string | Date | null;
	slate?: unknown;
};

function parseControlPolicyForAlgorithm(algorithmId: string, config: unknown) {
	if (algorithmId === REWARDS_MAKER_ALGORITHM_ID) {
		return RewardsMakerControlPolicySchema.safeParse(config);
	}
	if (algorithmId === METAR_LOCK_ALGORITHM_ID) {
		return MetarLockControlPolicySchema.safeParse(config);
	}
	if (algorithmId === WEATHER_PARITY_ALGORITHM_ID) {
		return WeatherParityControlPolicySchema.safeParse(config);
	}
	if (algorithmId === MACRO_PARITY_ALGORITHM_ID) {
		return MacroParityControlPolicySchema.safeParse(config);
	}
	return MarketMakerControlPolicySchema.safeParse(config);
}

async function rejectDailyLowOutsidePaperNonProd(
	tx: AlgorithmWriteTx,
	accountId: string,
	environment: string,
): Promise<AlgorithmWriteResult | null> {
	if (environment === "production") {
		return {
			status: "invalid_input",
			code: "daily_low_blocked_on_production",
			message:
				"metar-lock daily_low is blocked on production pending >=30d R2 FIFO validation (story.5076)",
		};
	}
	const connectionRows = (await tx.execute(
		sql`select kind from poly_wallet_connections where billing_account_id=${accountId} and revoked_at is null limit 8`,
	)) as unknown as Array<{ kind: string }>;
	const kinds = connectionRows.map((row) => row.kind);
	const isStrictlyPaperOnly =
		kinds.length > 0 &&
		!kinds.includes("privy_live") &&
		kinds.every((kind) => kind === "paper");
	if (!isStrictlyPaperOnly) {
		return {
			status: "invalid_input",
			code: "daily_low_requires_paper_venue",
			message:
				"metar-lock daily_low requires an active paper-only wallet connection (story.5076)",
		};
	}
	return null;
}

function validateMetarLockSelectorModePairing(
	policy: z.infer<typeof MetarLockControlPolicySchema>,
): AlgorithmWriteResult | null {
	if (policy.market.kind !== "metar_weather_ranked_universe") {
		return null;
	}
	const resolved = resolveMetarWeatherRankerVersion(policy.market.version);
	if (!resolved) {
		return {
			status: "invalid_input",
			code: "unknown_selector_version",
			message: "Unknown METAR weather selector version",
		};
	}
	const isDailyLowConfig = policy.config.temperatureMode === "daily_low";
	if (
		isDailyLowConfig &&
		resolved.id !== METAR_WEATHER_RANKER_DAILY_LOW_VERSION
	) {
		return {
			status: "invalid_input",
			code: "selector_mode_mismatch",
			message:
				"metar-lock daily_low requires market.version='metar-weather-ranker/daily-low'",
		};
	}
	if (
		!isDailyLowConfig &&
		resolved.id === METAR_WEATHER_RANKER_DAILY_LOW_VERSION
	) {
		return {
			status: "invalid_input",
			code: "selector_mode_mismatch",
			message:
				"metar-weather-ranker/daily-low requires config.temperatureMode='daily_low'",
		};
	}
	return null;
}

async function rejectDiagnosticCrossOutsidePaperNonProd(
	tx: AlgorithmWriteTx,
	accountId: string,
	environment: string,
	familyLabel = "metar-lock",
): Promise<AlgorithmWriteResult | null> {
	if (environment === "production") {
		return {
			status: "invalid_input",
			code: "diagnostic_cross_blocked_on_production",
			message: `${familyLabel} diagnostic_cross (TAKER — PAYS FEE) is hard-blocked on production; use maker_only`,
		};
	}
	const connectionRows = (await tx.execute(
		sql`select kind from poly_wallet_connections where billing_account_id=${accountId} and revoked_at is null limit 8`,
	)) as unknown as Array<{ kind: string }>;
	const kinds = connectionRows.map((row) => row.kind);
	const isStrictlyPaperOnly =
		kinds.length > 0 &&
		!kinds.includes("privy_live") &&
		kinds.every((kind) => kind === "paper");
	if (!isStrictlyPaperOnly) {
		return {
			status: "invalid_input",
			code: "diagnostic_cross_requires_paper_venue",
			message: `${familyLabel} diagnostic_cross (TAKER — PAYS FEE) requires an active paper-only wallet connection`,
		};
	}
	return null;
}

/**
 * The inventory's own control + observation mapping for one maker row. Shared with
 * `poly.account.maker-status.v1`, so both reads state the same facts (task.1791071233).
 */
export function mapMakerControlRow(
	row: RawMakerControlRow,
	now: number,
): ReadOutput["algorithms"][number] {
	const parsedPolicy = parseControlPolicyForAlgorithm(
		row.algorithm_id,
		row.config,
	);
	const time = row.observed_at
		? new Date(row.observed_at).getTime()
		: Number.NaN;
	const riskStartTime = row.risk_start
		? new Date(row.risk_start).getTime()
		: Number.NaN;
	const isConfirmedStopped =
		row.desired_enabled === 0 &&
		row.stop_status === "STOPPED" &&
		row.observed_revision === row.revision;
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
					: now - time >= MAKER_OBSERVATION_TTL_MS && !isConfirmedStopped
						? "stale"
						: !(row.desired_enabled === 1
									? row.stop_status === "ENABLED"
									: row.desired_enabled === 0 &&
										(row.stop_status === "STOPPED" ||
											row.stop_status === "STOPPING"))
							? "unconfirmed"
							: null;
	const parsedSlate =
		reason !== "missing" &&
		reason !== "revision_mismatch" &&
		row.slate !== null &&
		row.slate !== undefined
			? PolyAlgorithmSlateSchema.safeParse(row.slate)
			: null;
	return {
		assignmentId:
			row.algorithm_id === REWARDS_MAKER_ALGORITHM_ID
				? `rewards-maker:${row.environment}`
				: row.algorithm_id === METAR_LOCK_ALGORITHM_ID
					? `metar-lock:${row.environment}`
					: row.algorithm_id === WEATHER_PARITY_ALGORITHM_ID
						? `weather-parity:${row.environment}`
						: row.algorithm_id === MACRO_PARITY_ALGORITHM_ID
							? `macro-parity:${row.environment}`
							: `market-maker:${row.environment}`,
		algorithmId: row.algorithm_id,
		codeVersion:
			(
				ALGORITHM_DEFINITIONS as Record<
					string,
					{ codeVersion?: string } | undefined
				>
			)[row.algorithm_id]?.codeVersion ?? null,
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
			plannerDigest: row.planner_digest ?? null,
			status: row.stop_status,
			observedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
			freshUntil:
				Number.isFinite(time) && !(isConfirmedStopped && reason === null)
					? new Date(time + MAKER_OBSERVATION_TTL_MS).toISOString()
					: null,
			availabilityReason: reason,
			slate: parsedSlate?.success ? parsedSlate.data : null,
		},
		stopObservedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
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
}

export const algorithmInventoryHandler =
	(environment: string): AccountReadHandler<unknown, ReadOutput> =>
	async (tx, _input, accountId) => {
		const rows = await tx.execute(
			sql`select c.*, o.observed_revision, o.leader_epoch, o.build_sha, o.planner_digest, o.stop_status, o.observed_at, o.slate from poly_algorithm_controls c left join poly_algorithm_observations o on o.billing_account_id=c.billing_account_id and o.environment=c.environment and o.algorithm_id=c.algorithm_id where c.billing_account_id=${accountId} and c.environment=${environment} order by c.algorithm_id limit 101`,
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
			planner_digest?: string | null;
			stop_status: string | null;
			observed_at: string | Date | null;
			slate?: unknown;
		}>;
		const truncated = rawRows.length > 100;
		const now = Date.now();
		const algorithms: ReadOutput["algorithms"] = rawRows
			.slice(0, 100)
			.map((row) => mapMakerControlRow(row, now));
		// The authorized subject is explicit; enrollment identity is owner-only.
		const experimentRows =
			environment === "local" || environment === "preview"
				? await tx.execute(
						sql`select e.experiment_id, e.arm, e.stop_policy, e.stop_at, e.retired_at, g.per_order_usdc_cap, g.daily_usdc_cap
                          from poly_paper_experiments e
                          left join lateral (select g.per_order_usdc_cap, g.daily_usdc_cap from poly_wallet_grants g
                            where g.billing_account_id=e.billing_account_id and g.wallet_connection_id=e.connection_id
                              and ${enrolledPaperGrantMatches} and g.created_by_user_id=e.owner_user_id
                              and g.revoked_at is null and g.expires_at=e.stop_at and g.expires_at > now()
                            limit 1) g on true
                          where e.billing_account_id=${accountId} and e.environment=${environment}
                            and e.owner_user_id=current_setting('app.current_user_id', true) limit 1`,
					)
				: [];
		const experimentRow = (
			experimentRows as unknown as Array<{
				experiment_id: string;
				arm: string;
				stop_policy: "first_order" | "continuous";
				stop_at: Date | string;
				retired_at: Date | string | null;
				per_order_usdc_cap: string | number | null;
				daily_usdc_cap: string | number | null;
			}>
		)[0];
		return {
			billing_account_id: accountId,
			environment,
			experiment: experimentRow
				? {
						experimentId: experimentRow.experiment_id,
						arm: experimentRow.arm,
						stopPolicy: experimentRow.stop_policy,
						stopAt: new Date(experimentRow.stop_at).toISOString(),
						retiredAt: experimentRow.retired_at
							? new Date(experimentRow.retired_at).toISOString()
							: null,
						perOrderUsdcCap:
							experimentRow.per_order_usdc_cap == null
								? null
								: Number(experimentRow.per_order_usdc_cap),
						dailyUsdcCap:
							experimentRow.daily_usdc_cap == null
								? null
								: Number(experimentRow.daily_usdc_cap),
					}
				: null,
			evaluatedAt: new Date(now).toISOString(),
			algorithms,
			complete: !truncated,
		};
	};

type AlgorithmWriteTx = Parameters<
	AccountWriteHandler<WriteInput, WriteOutput>
>[0];
type AlgorithmWriteResult = Awaited<
	ReturnType<AccountWriteHandler<WriteInput, WriteOutput>>
>;
const applyAlgorithmCommand = async (
	tx: AlgorithmWriteTx,
	input: WriteInput,
	environment: string | undefined,
	context: {
		accountId: string;
		principalId: string;
		grantId: string | null;
		systemStop?: boolean;
		requirePaperVenue?: boolean;
	},
): Promise<AlgorithmWriteResult> => {
	if (!environment) throw new Error("deploy_environment_missing");
	const { accountId, principalId, grantId } = context;

	// Serialize enrollment, live linking, configuration and reservations.
	await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${accountId}))`);
	// bug.5353: run strictly paper-only venue check immediately after the advisory lock
	// and before experiments / idempotency replay / control lookups so live or dual
	// accounts can never replay cached ok or hit 409 ahead of HTTP 451.
	if (context.requirePaperVenue && input.action !== "disable") {
		const connectionRows = (await tx.execute(
			sql`select kind from poly_wallet_connections where billing_account_id=${accountId} and revoked_at is null limit 8`,
		)) as unknown as Array<{ kind: string }>;
		const kinds = connectionRows.map((row) => row.kind);
		const isStrictlyPaperOnly =
			kinds.length > 0 &&
			!kinds.includes("privy_live") &&
			kinds.every((kind) => kind === "paper");
		if (!isStrictlyPaperOnly) {
			return {
				status: "region_restricted",
				code: "live_or_unresolved_venue",
				message:
					"Non-production geo exemption requires an active paper-only wallet connection",
			};
		}
	}
	const experiments = await tx.execute(
		sql`select e.owner_user_id, e.environment, e.stop_policy, e.stop_at,
        e.retired_at, e.reserved_action_key, e.assignment_id,
        (select count(*) from poly_wallet_connections w
         where w.billing_account_id=e.billing_account_id and w.revoked_at is null) as active_connections,
        exists (select 1 from poly_wallet_connections w
          join billing_accounts b on b.id=w.billing_account_id and b.owner_user_id=e.owner_user_id
          join poly_wallet_grants g on g.wallet_connection_id=w.id and g.billing_account_id=w.billing_account_id
          where w.id=e.connection_id and w.billing_account_id=e.billing_account_id
            and w.created_by_user_id=e.owner_user_id and w.kind='paper' and w.revoked_at is null
            and w.custodial_consent_actor_kind='agent' and w.custodial_consent_actor_id=e.owner_user_id
            and w.custodial_consent_accepted_at is not null and w.paper_seed_usdc=10000
            and g.created_by_user_id=e.owner_user_id and g.revoked_at is null
            and ${enrolledPaperGrantMatches}
            and g.expires_at = e.stop_at and g.expires_at > now() and g.per_order_usdc_cap <= 8
            and g.daily_usdc_cap <= 10000 and g.scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[]) as valid_authority
      from poly_paper_experiments e where e.billing_account_id=${accountId}
        and not (e.retired_at is not null and e.assignment_id is null and e.reserved_action_key is null) limit 1`,
	);
	const experiment = (
		experiments as unknown as Array<{
			owner_user_id: string;
			environment: string;
			stop_policy: string;
			stop_at: Date | string;
			retired_at: Date | string | null;
			reserved_action_key: string | null;
			assignment_id: string | null;
			active_connections: string | number;
			valid_authority: boolean;
		}>
	)[0];
	if (
		experiment &&
		input.action === "disable" &&
		principalId !== experiment.owner_user_id &&
		!context.systemStop
	)
		return {
			status: "conflict",
			code: "paper_experiment_fenced",
			message: "Paper experiment authority is unavailable",
		};
	if (
		experiment &&
		input.action === "configure" &&
		(input.config.market.kind !== "condition" || input.config.maxMarkets !== 1)
	)
		return {
			status: "conflict",
			code: "paper_experiment_fenced",
			message: "Paper experiment requires one condition",
		};
	if (
		experiment &&
		input.action !== "disable" &&
		(principalId !== experiment.owner_user_id ||
			experiment.environment !== environment ||
			experiment.retired_at !== null ||
			new Date(experiment.stop_at).getTime() <= Date.now() ||
			Number(experiment.active_connections) !== 1 ||
			!experiment.valid_authority ||
			(input.action === "enable" &&
				experiment.stop_policy === "first_order" &&
				experiment.reserved_action_key !== null))
	) {
		return {
			status: "conflict",
			code: "paper_experiment_fenced",
			message: "Paper experiment authority is unavailable",
		};
	}
	const pinAssignment = async (config: unknown, riskStart: Date) => {
		if (!experiment) return true;
		const assignment = hashCanonical({
			algorithmId: input.algorithm_id,
			config,
			riskStartMs: riskStart.getTime(),
		});
		if (experiment.assignment_id !== null)
			return experiment.assignment_id === assignment;
		const pinned = await tx.execute(
			sql`update poly_paper_experiments set assignment_id=${assignment} where billing_account_id=${accountId} and assignment_id is null returning assignment_id`,
		);
		return pinned.length === 1;
	};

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
		sql`select c.environment, c.revision, c.desired_enabled, c.config, c.risk_start, o.observed_revision, o.stop_status, (o.observed_at >= now() - make_interval(secs => ${MAKER_OBSERVATION_TTL_MS / 1000}) and o.observed_at <= now()) as observation_fresh, exists (select 1 from poly_wallet_connections w where w.billing_account_id=c.billing_account_id and w.revoked_at is null) as has_wallet_connection from poly_algorithm_controls c left join poly_algorithm_observations o on o.billing_account_id=c.billing_account_id and o.environment=c.environment and o.algorithm_id=c.algorithm_id where c.billing_account_id=${accountId} and c.algorithm_id=${input.algorithm_id} and c.environment=${environment} limit 1 for update of c`,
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
		// task.1791071176 / task.1791071339: name only a selector version this build ships.
		if (
			input.config.market.kind === "ranked_universe" &&
			!resolveMarketRankerVersion(input.config.market.version)
		)
			return {
				status: "conflict",
				code: "config_invalid",
				message: "Unknown market selector version",
			};
		if (
			input.config.market.kind === "rewards_ranked_universe" &&
			!resolveRewardsRankerVersion(input.config.market.version)
		)
			return {
				status: "conflict",
				code: "config_invalid",
				message: "Unknown rewards selector version",
			};
		if (
			input.config.market.kind === "weather_parity_ranked_universe" &&
			!resolveWeatherParityRankerVersion(input.config.market.version)
		)
			return {
				status: "conflict",
				code: "config_invalid",
				message: "Unknown weather-parity selector version",
			};
		if (
			input.config.market.kind === "macro_parity_ranked_universe" &&
			!resolveMacroParityRankerVersion(input.config.market.version)
		)
			return {
				status: "conflict",
				code: "config_invalid",
				message: "Unknown macro-parity selector version",
			};
		if (
			input.algorithm_id === MACRO_PARITY_ALGORITHM_ID &&
			input.config.config.executionMode === "diagnostic_cross"
		) {
			const rejected = await rejectDiagnosticCrossOutsidePaperNonProd(
				tx,
				accountId,
				environment,
				"macro-parity",
			);
			if (rejected) return rejected;
		}
		if (input.algorithm_id === METAR_LOCK_ALGORITHM_ID) {
			const pairingRejected = validateMetarLockSelectorModePairing(
				input.config,
			);
			if (pairingRejected) return pairingRejected;
			if (input.config.config.temperatureMode === "daily_low") {
				const rejected = await rejectDailyLowOutsidePaperNonProd(
					tx,
					accountId,
					environment,
				);
				if (rejected) return rejected;
			}
			if (input.config.config.executionMode === "diagnostic_cross") {
				const rejected = await rejectDiagnosticCrossOutsidePaperNonProd(
					tx,
					accountId,
					environment,
				);
				if (rejected) return rejected;
			}
		}
		if (input.expected_revision === 0) {
			if (control)
				return {
					status: "conflict",
					code: "revision_conflict",
					message: "Refresh the algorithm settings before changing them",
				};
			const riskStart = new Date(input.canary_start_ms ?? Date.now());
			if (!(await pinAssignment(input.config, riskStart)))
				return {
					status: "conflict",
					code: "paper_experiment_assignment_frozen",
					message: "Experiment assignment is frozen",
				};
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
				sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: 0, configured: false }, after: { enabled: false, revision: 1, configured: true } })}::jsonb)`,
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
		// bug.5306: configure applies while On. The running lane stops at the
		// revision change and the games in play are restored under the new policy;
		// an On account still passes enable's own checks.
		const enabledNow = control.desired_enabled === 1;
		if (enabledNow && !control.has_wallet_connection)
			return {
				status: "conflict",
				code: "wallet_connection_missing",
				message: "Connect an active trading wallet before enabling",
			};
		if (
			enabledNow &&
			!parseControlPolicyForAlgorithm(input.algorithm_id, input.config).success
		)
			return {
				status: "conflict",
				code: "config_invalid",
				message: "Configure a valid policy before enabling",
			};
		const wasConfigured = parseControlPolicyForAlgorithm(
			input.algorithm_id,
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
		if (!(await pinAssignment(input.config, nextRiskStart)))
			return {
				status: "conflict",
				code: "paper_experiment_assignment_frozen",
				message: "Experiment assignment is frozen",
			};
		const revision = control.revision + 1;
		await tx.execute(
			sql`update poly_algorithm_controls set config=${JSON.stringify(input.config)}::jsonb, risk_start=${nextRiskStart.toISOString()}::timestamptz, revision=${revision}, updated_at=now() where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and revision=${control.revision}`,
		);
		const result: WriteOutput = { revision, status: "accepted" };
		await tx.execute(
			sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: enabledNow, revision: control.revision, configured: wasConfigured }, after: { enabled: enabledNow, revision, configured: true } })}::jsonb)`,
		);
		return { status: "ok", data: result };
	}

	if (input.action === "disable") {
		if (input.retire && input.expected_revision === 0) {
			// bug.5247, use-account-controls: an owner de-enrolls an enrollment that
			// never ran once its deadline has passed. The row stays, retired; the
			// grant stops expiring; readers then treat the account as ordinary.
			const denied: AlgorithmWriteResult = {
				status: "conflict",
				code: "paper_experiment_retirement_denied",
				message: "Owner enrollment is unavailable for de-enrollment",
			};
			if (
				!experiment ||
				context.systemStop ||
				principalId !== experiment.owner_user_id ||
				experiment.environment !== environment ||
				experiment.retired_at !== null ||
				experiment.assignment_id !== null ||
				experiment.reserved_action_key !== null ||
				new Date(experiment.stop_at).getTime() > Date.now()
			)
				return denied;
			const ran = await tx.execute(sql`select
                exists (select 1 from poly_algorithm_controls where billing_account_id=${accountId}) as has_control,
                exists (select 1 from poly_algorithm_commands where billing_account_id=${accountId}) as has_command,
                exists (select 1 from poly_copy_trade_fills where billing_account_id=${accountId} and mode='paper') as has_fill,
                exists (select 1 from poly_paper_experiments e join poly_wallet_grants g on g.id=e.grant_id and g.billing_account_id=e.billing_account_id
                  where e.billing_account_id=${accountId} and g.revoked_at is null) as grant_live`);
			const facts = (
				ran as unknown as Array<{
					has_control: boolean;
					has_command: boolean;
					has_fill: boolean;
					grant_live: boolean;
				}>
			)[0];
			if (
				!facts ||
				facts.has_control ||
				facts.has_command ||
				facts.has_fill ||
				!facts.grant_live
			)
				return denied;
			const retired = await tx.execute(
				sql`update poly_paper_experiments set retired_at=now() where billing_account_id=${accountId} and environment=${environment} and owner_user_id=${principalId} and retired_at is null and assignment_id is null and reserved_action_key is null and stop_at <= now() returning grant_id`,
			);
			const enrollGrantId = (
				retired as unknown as Array<{ grant_id: string }>
			)[0]?.grant_id;
			const freed = enrollGrantId
				? await tx.execute(
						sql`update poly_wallet_grants set expires_at=null where id=${enrollGrantId} and billing_account_id=${accountId} and revoked_at is null returning id`,
					)
				: [];
			// Throw, not return: a partial write must roll back with the transaction.
			if (retired.length !== 1 || freed.length !== 1)
				throw new Error("paper_experiment_deenroll_incomplete");
			const result: WriteOutput = { revision: 0, status: "accepted" };
			await tx.execute(
				sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, deenrolled: true })}::jsonb)`,
			);
			return { status: "ok", data: result };
		}
		if (input.retire) {
			if (
				!experiment ||
				context.systemStop ||
				principalId !== experiment.owner_user_id ||
				experiment.environment !== environment ||
				experiment.retired_at !== null
			)
				return {
					status: "conflict",
					code: "paper_experiment_retirement_denied",
					message: "Owner enrollment is unavailable for retirement",
				};
			if (
				!control ||
				control.revision !== input.expected_revision ||
				control.desired_enabled !== 0 ||
				control.observed_revision !== control.revision ||
				control.stop_status !== "STOPPED"
			)
				return {
					status: "conflict",
					code: "paper_experiment_stop_unconfirmed",
					message: "Stop must be confirmed at the current revision",
				};
			const evidence = await tx.execute(sql`select
                exists (select 1 from poly_algorithm_commands where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and request->>'action'='enable' and result->>'status'='accepted') as was_enabled,
                exists (select 1 from poly_copy_trade_fills where billing_account_id=${accountId} and mode='paper' and algorithm_id=${input.algorithm_id} and (status in ('pending','open','partial','error') or (status='canceled' and (attributes->'final_order_observation'->>'status') is distinct from 'canceled'))) as unresolved`);
			const facts = (
				evidence as unknown as Array<{
					was_enabled: boolean;
					unresolved: boolean;
				}>
			)[0];
			if (!facts?.was_enabled || facts.unresolved)
				return {
					status: "conflict",
					code: "paper_experiment_reconciliation_incomplete",
					message: "An enabled run with reconciled orders is required",
				};
			const retired = await tx.execute(
				sql`update poly_paper_experiments set retired_at=now() where billing_account_id=${accountId} and environment=${environment} and owner_user_id=${principalId} and retired_at is null returning billing_account_id`,
			);
			if (retired.length !== 1)
				return {
					status: "conflict",
					code: "paper_experiment_retirement_denied",
					message: "Owner enrollment is unavailable for retirement",
				};
			const result: WriteOutput = {
				revision: control.revision,
				status: "accepted",
			};
			await tx.execute(
				sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, retired: true })}::jsonb)`,
			);
			return { status: "ok", data: result };
		}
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
				sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: 0, configured: false }, after: { enabled: false, revision: 1, configured: false } })}::jsonb)`,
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
			sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: control.desired_enabled === 1, revision: control.revision }, after: { enabled: false, revision } })}::jsonb)`,
		);
		return { status: "ok", data: result };
	}

	// action === "enable"
	if (
		experiment &&
		(!control ||
			!experiment.assignment_id ||
			experiment.assignment_id !==
				hashCanonical({
					algorithmId: input.algorithm_id,
					config: control.config,
					riskStartMs: new Date(control.risk_start).getTime(),
				}))
	)
		return {
			status: "conflict",
			code: "paper_experiment_assignment_frozen",
			message: "Experiment assignment is unavailable",
		};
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
	const parsedEnablePolicy = parseControlPolicyForAlgorithm(
		input.algorithm_id,
		control.config,
	);
	if (!parsedEnablePolicy.success)
		return {
			status: "conflict",
			code: "config_invalid",
			message: "Configure a valid policy before enabling",
		};
	if (input.algorithm_id === METAR_LOCK_ALGORITHM_ID) {
		const metarPolicy = MetarLockControlPolicySchema.safeParse(control.config);
		if (metarPolicy.success) {
			const pairingRejected = validateMetarLockSelectorModePairing(
				metarPolicy.data,
			);
			if (pairingRejected) return pairingRejected;
			if (metarPolicy.data.config.temperatureMode === "daily_low") {
				const rejected = await rejectDailyLowOutsidePaperNonProd(
					tx,
					accountId,
					environment,
				);
				if (rejected) return rejected;
			}
			if (metarPolicy.data.config.executionMode === "diagnostic_cross") {
				const rejected = await rejectDiagnosticCrossOutsidePaperNonProd(
					tx,
					accountId,
					environment,
				);
				if (rejected) return rejected;
			}
		}
	}
	if (input.algorithm_id === MACRO_PARITY_ALGORITHM_ID) {
		const macroPolicy = MacroParityControlPolicySchema.safeParse(
			control.config,
		);
		if (
			macroPolicy.success &&
			macroPolicy.data.config.executionMode === "diagnostic_cross"
		) {
			const rejected = await rejectDiagnosticCrossOutsidePaperNonProd(
				tx,
				accountId,
				environment,
				"macro-parity",
			);
			if (rejected) return rejected;
		}
	}
	if (control.stop_status === "STOPPING" && control.observation_fresh)
		return {
			status: "conflict",
			code: "stop_unconfirmed",
			message: "Wait for active stop cancellation to finish before enabling",
		};
	const revision = control.revision + 1;
	await tx.execute(
		sql`update poly_algorithm_controls set desired_enabled=1, revision=${revision}, updated_at=now() where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${input.algorithm_id} and revision=${control.revision}`,
	);
	const result: WriteOutput = { revision, status: "accepted" };
	await tx.execute(
		sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, grant_id, request, result) values (${accountId}, ${environment}, ${input.algorithm_id}, ${input.idempotency_key}, ${principalId}, ${grantId}, ${JSON.stringify(input)}::jsonb, ${JSON.stringify({ ...result, before: { enabled: false, revision: control.revision }, after: { enabled: true, revision } })}::jsonb)`,
	);
	return { status: "ok", data: result };
};

export const createAlgorithmApplyHandler =
	(
		environment: string | undefined,
		options?: { readonly requirePaperVenue?: boolean },
	): AccountWriteHandler<WriteInput, WriteOutput> =>
	(tx, input, context) =>
		applyAlgorithmCommand(tx, input, environment, {
			accountId: context.accountId,
			principalId: context.principalId,
			grantId: context.access.grantId,
			...(options?.requirePaperVenue ? { requirePaperVenue: true } : {}),
		});

/** Internal safety stop, attributed to the actual system actor, never the subject owner. */
export const applySystemAlgorithmStop = (
	tx: AlgorithmWriteTx,
	input: Extract<WriteInput, { action: "disable" }>,
	environment: string,
	context: { accountId: string; systemPrincipalId: string },
): Promise<AlgorithmWriteResult> => {
	if (
		context.systemPrincipalId !== COGNI_SYSTEM_PRINCIPAL_USER_ID ||
		input.billing_account_id !== context.accountId
	)
		throw new Error("invalid_system_stop_actor");
	return applyAlgorithmCommand(tx, input, environment, {
		accountId: context.accountId,
		principalId: context.systemPrincipalId,
		grantId: null,
		systemStop: true,
	});
};

export const algorithmApplyHandler = createAlgorithmApplyHandler(undefined);
