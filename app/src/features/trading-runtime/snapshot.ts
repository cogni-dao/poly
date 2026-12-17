// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Read-only snapshot policy over existing saved maker facts. */
import {
	MarketMakerControlPolicySchema,
	type RuntimeReadRequest,
	RuntimeReadRequestSchema,
	RuntimeSnapshotSchema,
} from "@cogni/poly-node-contracts";
import {
	hashCanonical,
	joinMarketMakerInput,
	marketMakerDefinition,
	validateRuntimeSnapshot,
} from "@cogni/poly-trading-runtime";
import { RuntimeReadError } from "./auth";
export interface SavedRuntimeSnapshot {
	controlRevision: number;
	accountId: string;
	codeVersion: unknown;
	sourceRun: unknown;
	mode: "live" | "paper";
	config: unknown;
	effectiveConfig: unknown;
	canonicalInput: unknown;
	runFacts: unknown;
	assignmentId: string;
	algorithmVersionId: string;
	configHash: string;
	inputSnapshotId: string;
	inputContractVersion: string;
	plannerDigest: string;
	decidedAtMs: number;
}
export interface RuntimeSnapshotReader {
	read(
		request: RuntimeReadRequest,
		signal: AbortSignal,
		deadlineAt: number,
	): Promise<SavedRuntimeSnapshot | null>;
}
export function createRuntimeSnapshotService(deps: {
	reader: RuntimeSnapshotReader;
	environment: string;
	buildSha: string;
	now: () => number;
}) {
	return async (value: unknown, signal: AbortSignal, deadlineAt: number) => {
		signal.throwIfAborted();
		if (
			value &&
			typeof value === "object" &&
			"protocolVersion" in value &&
			value.protocolVersion !== 1
		)
			throw new RuntimeReadError("runtime_protocol_unsupported", 409);
		const parsed = RuntimeReadRequestSchema.safeParse(value);
		if (!parsed.success)
			throw new RuntimeReadError("runtime_request_invalid", 400);
		const request = parsed.data;
		if (request.environment !== deps.environment)
			throw new RuntimeReadError("runtime_subject_forbidden", 403);
		const row = await deps.reader.read(request, signal, deadlineAt);
		signal.throwIfAborted();
		if (!row) throw new RuntimeReadError("runtime_snapshot_unavailable");
		if (row.accountId !== request.controlId)
			throw new RuntimeReadError("runtime_snapshot_identity_invalid");
		const policy = MarketMakerControlPolicySchema.safeParse(row.config);
		const effective = marketMakerDefinition.parseConfig(row.effectiveConfig);
		const config = effective.success ? effective.data : null;
		if (!policy.success || !config || hashCanonical(config) !== row.configHash)
			throw new RuntimeReadError("runtime_config_invalid");
		// Risk headroom may only lower the session market cap. Other native policy fields stay fixed.
		for (const [key, value] of Object.entries(policy.data.config)) {
			if (key === "marketCapUsd") {
				if (config.marketCapUsd > Number(value))
					throw new RuntimeReadError("runtime_config_invalid");
			} else if (
				JSON.stringify(config[key as keyof typeof config]) !==
				JSON.stringify(value)
			)
				throw new RuntimeReadError("runtime_config_invalid");
		}

		let input: unknown;
		try {
			input = joinMarketMakerInput(
				row.canonicalInput as Parameters<typeof joinMarketMakerInput>[0],
				row.runFacts as Parameters<typeof joinMarketMakerInput>[1],
			);
		} catch {
			throw new RuntimeReadError("runtime_snapshot_invalid");
		}
		const result = RuntimeSnapshotSchema.safeParse({
			protocolVersion: 1,
			service: "poly",
			node: "poly",
			environment: deps.environment,
			buildSha: deps.buildSha,
			observedAtMs: row.decidedAtMs,
			controlRevision: row.controlRevision,
			accountId: row.accountId,
			executionMode: row.mode,
			codeVersion: row.codeVersion,
			sourceRun: row.sourceRun,
			assignmentId: row.assignmentId,
			algorithmId: "poly.market-maker.two-sided",
			algorithmVersionId: row.algorithmVersionId,
			configHash: row.configHash,
			inputSnapshotId: row.inputSnapshotId,
			inputContractVersion: row.inputContractVersion,
			configSchemaVersion: "market-maker-config-v5",
			plannerDigest: row.plannerDigest,
			config,
			input,
		});
		if (
			policy.success &&
			policy.data.market.kind === "condition" &&
			result.success &&
			result.data.input.conditionId !== policy.data.market.conditionId
		)
			throw new RuntimeReadError("runtime_snapshot_identity_invalid");
		if (!result.success) throw new RuntimeReadError("runtime_snapshot_invalid");
		try {
			validateRuntimeSnapshot(result.data, deps.environment, deps.now());
		} catch {
			throw new RuntimeReadError("runtime_snapshot_stale_or_invalid");
		}
		signal.throwIfAborted();
		return result.data;
	};
}
