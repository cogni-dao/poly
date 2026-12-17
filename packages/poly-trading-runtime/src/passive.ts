// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Passive replay has a read port only. Proposed actions never grant dispatch. */
import { RuntimeSnapshotSchema } from "@cogni/poly-node-contracts";
import { evaluateAlgorithm, hashCanonical } from "./contract";
import { marketMakerDefinition } from "./market-maker/definition";
import {
	MARKET_MAKER_INPUT_CONTRACT_V2,
	splitMarketMakerInput,
} from "./market-maker/planner/input-split";
import { MARKET_MAKER_STALE_AFTER_MS } from "./market-maker/planner/plan";
export function refusePassiveDispatch(): never {
	throw new Error("passive_dispatch_refused");
}
export function validateRuntimeSnapshot(
	value: unknown,
	environment: string,
	nowMs: number,
) {
	if (!Number.isFinite(nowMs) || nowMs < 0)
		throw new Error("runtime_clock_invalid");
	const s = RuntimeSnapshotSchema.parse(value);
	if (s.environment !== environment)
		throw new Error("runtime_environment_invalid");
	if (s.plannerDigest !== "46037dc0cb10916235b0bf6daabd09145b240b58")
		throw new Error("runtime_planner_incompatible");
	const cfg = marketMakerDefinition.parseConfig(s.config);
	if (!cfg.success || hashCanonical(cfg.data) !== s.configHash)
		throw new Error("runtime_config_invalid");
	const parsedInput = marketMakerDefinition.parseInput(s.input);
	if (!parsedInput.success) throw new Error("runtime_snapshot_invalid");
	if (hashCanonical(parsedInput.data) !== s.sourceRun.inputHash)
		throw new Error("runtime_run_input_invalid");
	const expectedVersion = hashCanonical({
		algorithm_id: s.algorithmId,
		implementation_revision: s.sourceRun.implementationRevision,
		code_version: s.codeVersion,
		input_contract_version: s.inputContractVersion,
		config_schema_version: s.configSchemaVersion,
		config_hash: s.configHash,
	});
	if (expectedVersion !== s.algorithmVersionId)
		throw new Error("runtime_source_version_invalid");
	const split = splitMarketMakerInput(parsedInput.data);
	if (
		hashCanonical({
			algorithm_id: s.algorithmId,
			input_contract_version: MARKET_MAKER_INPUT_CONTRACT_V2,
			canonical_input: split.facts,
		}) !== s.inputSnapshotId
	)
		throw new Error("runtime_snapshot_identity_invalid");
	const age = (stamp: number | undefined, limit: number) => {
		if (stamp === undefined || nowMs - stamp > limit || stamp - nowMs > 1000)
			throw new Error("runtime_snapshot_stale");
	};
	age(s.observedAtMs, 5000);
	age(s.sourceRun.decidedAtMs, 5000);
	if (
		s.sourceRun.decidedAtMs !== s.observedAtMs ||
		s.sourceRun.trigger.observedAtMs > s.input.nowMs + 1000 ||
		s.input.nowMs > s.sourceRun.decidedAtMs + 1000
	)
		throw new Error("runtime_run_timing_invalid");
	age(s.input.nowMs, 5000);
	const sourceFactTime = (stamp: number | undefined) => {
		if (stamp !== undefined && stamp > s.input.nowMs + 1000)
			throw new Error("runtime_run_timing_invalid");
	};
	sourceFactTime(s.input.game?.observedAtMs);
	sourceFactTime(s.input.account?.observedAtMs);
	for (const stamp of Object.values(s.input.account?.lastFillAtByToken ?? {}))
		sourceFactTime(stamp);
	for (const order of s.input.ownOrders) sourceFactTime(order.placedAtMs);
	for (const t of s.input.tokens) {
		sourceFactTime(t.book?.observedAtMs);
		sourceFactTime(t.metadata?.observedAtMs);
		for (const frame of t.bookHistory ?? []) sourceFactTime(frame.observedAtMs);
		age(t.book?.observedAtMs, MARKET_MAKER_STALE_AFTER_MS.book);
		age(t.metadata?.observedAtMs, MARKET_MAKER_STALE_AFTER_MS.metadata);
	}
	age(s.input.game?.observedAtMs, MARKET_MAKER_STALE_AFTER_MS.game);
	age(s.input.account?.observedAtMs, MARKET_MAKER_STALE_AFTER_MS.account);
	if (
		new Set(s.input.tokens.map((t) => t.tokenId)).size !== 2 ||
		s.assignmentId !==
			`market-maker:${environment}:r${s.controlRevision}:${s.input.conditionId}`
	)
		throw new Error("runtime_snapshot_identity_invalid");
	const tokenIds = new Set(s.input.tokens.map((t) => t.tokenId));
	if (
		s.input.ownOrders.some((o) => !tokenIds.has(o.tokenId)) ||
		s.input.account?.holdings.some((h) => !tokenIds.has(h.tokenId))
	)
		throw new Error("runtime_snapshot_identity_invalid");
	return { ...s, input: parsedInput.data, config: cfg.data };
}
export function createPassivePlanner(deps: {
	environment: string;
	buildSha: string;
	now: () => number;
	readSnapshot: (signal: AbortSignal) => Promise<unknown>;
}) {
	return {
		dispatch: refusePassiveDispatch,
		async probe(signal: AbortSignal) {
			signal.throwIfAborted();
			const raw = await deps.readSnapshot(signal);
			signal.throwIfAborted();
			const s = validateRuntimeSnapshot(raw, deps.environment, deps.now());
			const evaluation = evaluateAlgorithm({
				definition: marketMakerDefinition,
				input: s.input,
				config: s.config,
				implementationRevision: deps.buildSha,
				assignmentId: s.assignmentId,
				correlationId: `passive:${s.sourceRun.decisionId}`,
			});
			validateRuntimeSnapshot(raw, deps.environment, deps.now());
			signal.throwIfAborted();
			return {
				mode: "passive" as const,
				productionDispatch: "refused" as const,
				sourceBuildSha: s.buildSha,
				sourceAppBuildSha: s.buildSha,
				inputContractVersion: s.inputContractVersion,
				configSchemaVersion: s.configSchemaVersion,
				plannerDigest: s.plannerDigest,
				sourceAlgorithmVersionId: s.algorithmVersionId,
				sourceRun: s.sourceRun,
				sourceLineage: {
					algorithm_id: s.algorithmId,
					algorithm_version_id: s.algorithmVersionId,
					config_hash: s.configHash,
					input_snapshot_id: s.inputSnapshotId,
					assignment_id: s.assignmentId,
					correlation_id: s.sourceRun.correlationId,
				},
				accountId: s.accountId,
				executionMode: s.executionMode,
				codeVersion: s.codeVersion,
				replayCorrelationId: evaluation.lineage.correlation_id,
				snapshotId: s.inputSnapshotId,
				observedAtMs: deps.now(),
				evaluation,
			};
		},
	};
}
