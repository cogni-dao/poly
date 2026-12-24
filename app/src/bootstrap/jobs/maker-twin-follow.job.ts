// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/maker-twin-follow.job`
 * Purpose: The production twin follower (task.1791071152, hub atom `production-twin`). Every 60 s
 *   the job leader reads the named source's public stamp and the twin's maker control, brings the
 *   twin to the source's market, config and maxMarkets (the twin keeps its own risk) through `executeAccountWrite` as `node-ai`, and journals
 *   the tick's match/skew state.
 * Scope: Leader-only job on preview and candidate-a. Production runs no follower.
 * Invariants:
 *   - NO_WRITE_ON_DOUBT: an unreadable, oversize or invalid stamp, a source revision lower than
 *     the journal's newest, a failed twin read or a live-venue twin gives no write.
 *   - KEEP_THE_OWNERS_CHOICE: the plan (`planTwinFollow`) never writes a twin the owner disabled.
 *   - ONE_DOOR: every write is the delegated `poly.account.algorithms-apply.v1` capability as
 *     `node-ai`; the owner's `account:read` + `poly.account:write` grants bound it.
 *   - SOURCE_IS_READ_ONLY: the source is only fetched over its public HTTP stamp.
 * Side-effects: IO (one HTTPS GET per tick, app-role reads and writes, service-pool journal writes),
 *   logging.
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	makerPolicyHash,
	planTwinFollow,
	resolveMakerVersion,
	sourceSideOf,
	type TwinFollowStep,
	type TwinLastCommand,
	twinStateOf,
	versionKeyText,
} from "@/features/algorithms/market-maker/twin";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import type { TwinFollowBinding } from "../twin/bindings";
import type { TwinJournalWriter } from "../twin/journal";
import type { MakerSideResult } from "../twin/node-ai-maker-reads";
import type { StampFetchResult } from "../twin/stamp-fetch";

export const TWIN_FOLLOW_POLL_MS = 60_000;
export const TWIN_FOLLOW_FIRST_DELAY_MS = 20_000;
const PRUNE_EVERY_MS = 60 * 60_000;
export type TwinApplyOutcome =
	| { readonly status: "ok"; readonly revision: number }
	| { readonly status: "refused"; readonly code: string };

export interface TwinFollowDeps {
	readonly binding: TwinFollowBinding;
	/** This deploy environment; the journal and the twin control are keyed by it. */
	readonly environment: string;
	readonly fetchStamp: () => Promise<StampFetchResult>;
	readonly readTwin: (billingAccountId: string) => Promise<MakerSideResult>;
	readonly readLastCommand: (
		billingAccountId: string,
	) => Promise<TwinLastCommand | null>;
	readonly apply: (input: {
		readonly step: TwinFollowStep;
		readonly policy: Readonly<Record<string, unknown>>;
	}) => Promise<TwinApplyOutcome>;
	readonly journal: TwinJournalWriter;
	readonly logger: LoggerPort;
	readonly now?: () => number;
}

/** Map a refused write to the reason the design names. */
export function refusalReason(code: string): string {
	if (code === "denied") return "grant_missing";
	if (code === "paper_experiment_fenced") return "twin_not_eligible";
	return code;
}

/** One follower tick. Exported for tests; the job wraps it in a timer. */
export async function runTwinFollowTick(deps: TwinFollowDeps): Promise<void> {
	const now = deps.now ?? Date.now;
	const log = deps.logger;
	const twinId = deps.binding.twinBillingAccountId;
	const key = {
		billingAccountId: twinId,
		environment: deps.environment,
		algorithmId: deps.binding.algorithmId,
	};
	const startedAt = now();

	const [stamp, twinRead, lastSourceRevision] = await Promise.all([
		deps.fetchStamp(),
		deps.readTwin(twinId).catch(
			(): MakerSideResult => ({
				status: "failed",
				reason: "twin_read_threw",
			}),
		),
		deps.journal.lastSourceRevision(key).catch(() => null),
	]);
	let lastCommand: TwinLastCommand | null = null;
	let lastCommandRead = true;
	try {
		lastCommand = await deps.readLastCommand(twinId);
	} catch {
		lastCommandRead = false;
	}

	const backwards =
		stamp.status === "ok" &&
		lastSourceRevision !== null &&
		stamp.stamp.control.revision < lastSourceRevision;
	const source = stamp.status === "ok" && !backwards ? stamp.stamp : null;
	const twin = twinRead.status === "ok" ? twinRead.side : null;

	// The journal state compares the followed policy hash (`market`, `config`, `maxMarkets`),
	// while the journal columns retain the full `policy_hash` for audit (bug.5339).
	const state = twinStateOf({
		source: source ? sourceSideOf(source) : null,
		twin: twin
			? {
					version: resolveMakerVersion(twin.facts),
					followedPolicyHash: twin.followedPolicyHash,
				}
			: null,
	});

	let planReason: string;
	let applied = 0;
	let refusal: string | null = null;
	if (!twin || !lastCommandRead) {
		planReason =
			twinRead.status === "authority_unavailable"
				? "grant_missing"
				: twinRead.status === "no_control"
					? "twin_control_missing"
					: "twin_unreadable";
	} else if (twin.venue !== "paper") {
		planReason = "twin_not_eligible";
	} else {
		const plan = planTwinFollow({
			source: source
				? {
						revision: source.control.revision,
						effectiveConfig: source.control.policy,
					}
				: null,
			twin: {
				revision: twin.row.revision,
				desiredEnabled: twin.row.desiredEnabled,
				effectiveConfig: twin.policy,
			},
			lastTwinCommand: lastCommand,
			lastSourceRevision,
		});
		planReason = backwards ? "source_revision_backwards" : plan.reason;
		if (plan.kind === "apply") {
			for (const step of plan.steps) {
				const outcome = await deps.apply({ step, policy: plan.policy });
				log.info(
					{
						event: EVENT_NAMES.POLY_MAKER_TWIN_FOLLOW_COMMAND,
						twin_account: twinId,
						action: step.action,
						expected_revision: step.expectedRevision,
						idempotency_key: step.idempotencyKey,
						outcome: outcome.status,
						code:
							outcome.status === "refused" ? refusalReason(outcome.code) : null,
					},
					"twin follow command",
				);
				if (outcome.status !== "ok") {
					refusal = refusalReason(outcome.code);
					break;
				}
				applied += 1;
			}
		}
	}

	let journal: string | null = null;
	try {
		journal = await deps.journal.record(
			{
				...key,
				state: state.state,
				reason: state.reason,
				sourceRevision: source?.control.revision ?? null,
				sourceKey: source?.version.key
					? versionKeyText({
							...source.version.key,
							config_hash: source.version.key.config_hash as `sha256:${string}`,
						})
					: null,
				sourcePolicyHash: source?.policy_hash ?? null,
				twinRevision: twin?.row.revision ?? null,
				twinKey: (() => {
					const v = twin ? resolveMakerVersion(twin.facts) : null;
					return v?.state === "known" ? versionKeyText(v.key) : null;
				})(),
				twinPolicyHash: twin ? makerPolicyHash(twin.policy) : null,
			},
			now(),
		);
	} catch {
		journal = "failed";
	}

	// The followed fields match while the whole policy differs: only `risk` (the twin owner's) differs.
	const riskDiffers =
		(planReason === "in_sync" || planReason === "resume_enable") &&
		source !== null &&
		twin !== null &&
		makerPolicyHash(source.control.policy) !== makerPolicyHash(twin.policy);

	log.info(
		{
			event: EVENT_NAMES.POLY_MAKER_TWIN_FOLLOW_TICK,
			source_environment: deps.binding.sourceEnvironment,
			twin_account: twinId,
			stamp: stamp.status === "ok" ? "ok" : stamp.reason,
			source_revision:
				stamp.status === "ok" ? stamp.stamp.control.revision : null,
			twin_revision: twin?.row.revision ?? null,
			plan: planReason,
			risk_differs: riskDiffers,
			applied,
			refusal,
			state: state.state,
			state_reason: state.reason,
			journal,
			duration_ms: now() - startedAt,
		},
		"twin follow tick",
	);
}

export function startMakerTwinFollowJob(
	deps: TwinFollowDeps & { readonly pollMs?: number },
): () => void {
	const pollMs = deps.pollMs ?? TWIN_FOLLOW_POLL_MS;
	const log = deps.logger.child({ component: "maker-twin-follow-job" });
	let running = false;
	let stopped = false;
	let lastPruneAt = 0;
	const tick = async () => {
		if (stopped || running) return;
		running = true;
		try {
			await runTwinFollowTick({ ...deps, logger: log });
			if (Date.now() - lastPruneAt > PRUNE_EVERY_MS) {
				lastPruneAt = Date.now();
				await deps.journal.prune();
			}
		} catch (err: unknown) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_MAKER_TWIN_FOLLOW_TICK,
					outcome: "error",
					...safeErrorDimensions(err),
				},
				"twin follow tick failed",
			);
		} finally {
			running = false;
		}
	};
	log.info(
		{
			event: "poly.maker_twin.follow_job_start",
			source: deps.binding.sourceUrl,
			twin_account: deps.binding.twinBillingAccountId,
			poll_ms: pollMs,
		},
		"twin follow job starting",
	);
	const first = setTimeout(() => void tick(), TWIN_FOLLOW_FIRST_DELAY_MS);
	first.unref?.();
	const handle = setInterval(() => void tick(), pollMs);
	handle.unref?.();
	return () => {
		stopped = true;
		clearTimeout(first);
		clearInterval(handle);
	};
}
