// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/contract.ts
 * Purpose: Pure canonical bytes hashing, typed decision/lineage envelopes, zero-dependency strict validators, and deterministic evaluation wrapper for Kalshi earnings mention passive NO-maker research.
 * Scope: Standalone quant prototype under scripts/quant/kalshi-earnings/; mirrors app/src/features/algorithms/contract.ts without modifying the pinned app family registry.
 * Invariants:
 *   - SAME_BYTES_AS_APP_CONTRACT — hashCanonical produces byte-identical SHA-256 digests to app/src/features/algorithms/contract.ts.
 *   - ZERO_IO — imports only createHash from node:crypto (zero external dependencies).
 *   - INVALID_FACTS_FAIL_CLOSED — invalid config, revision, or input returns blocked with zero orders and zero cancellations.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import { createHash } from "node:crypto";

export const EARNINGS_REASON_CLASSES = [
	"acting",
	"expected_hold",
	"failure",
] as const;

export type AlgorithmReasonClass = (typeof EARNINGS_REASON_CLASSES)[number];

export const EARNINGS_ALGORITHM_ID = "kalshi.earnings-mention.passive-no-maker";

const HEX_SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const GIT_SHA40_RE = /^[a-f0-9]{40}$/;

export function isHexSha256(value: unknown): value is `sha256:${string}` {
	return typeof value === "string" && HEX_SHA256_RE.test(value);
}

export function isGitSha40(value: unknown): value is string {
	return typeof value === "string" && GIT_SHA40_RE.test(value);
}

export function isPlainObject(
	value: unknown,
): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasExactKeys(
	obj: Record<string, unknown>,
	allowed: readonly string[],
): boolean {
	const allowedSet = new Set(allowed);
	for (const key of Object.keys(obj)) {
		if (!allowedSet.has(key)) return false;
	}
	return true;
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export interface EarningsLineage {
	readonly algorithm_id: string;
	readonly algorithm_version_id: `sha256:${string}`;
	readonly config_hash: `sha256:${string}`;
	readonly input_snapshot_id: `sha256:${string}`;
	readonly assignment_id: string;
	readonly correlation_id: string;
}

export function parseEarningsLineage(value: unknown): EarningsLineage {
	if (
		!isPlainObject(value) ||
		!hasExactKeys(value, [
			"algorithm_id",
			"algorithm_version_id",
			"config_hash",
			"input_snapshot_id",
			"assignment_id",
			"correlation_id",
		])
	) {
		throw new Error("invalid_earnings_lineage_shape");
	}
	if (
		!isNonEmptyString(value.algorithm_id) ||
		!isHexSha256(value.algorithm_version_id) ||
		!isHexSha256(value.config_hash) ||
		!isHexSha256(value.input_snapshot_id) ||
		!isNonEmptyString(value.assignment_id) ||
		!isNonEmptyString(value.correlation_id)
	) {
		throw new Error("invalid_earnings_lineage_fields");
	}
	return {
		algorithm_id: value.algorithm_id,
		algorithm_version_id: value.algorithm_version_id,
		config_hash: value.config_hash,
		input_snapshot_id: value.input_snapshot_id,
		assignment_id: value.assignment_id,
		correlation_id: value.correlation_id,
	};
}

export type CanonicalEarningsOrder = Readonly<{
	market_id: string;
	event_ticker: string;
	ticker: string;
	outcome: "NO";
	side: "BUY" | "SELL";
	size_usd: number;
	shares: number;
	limit_price: number;
	post_only: true;
	position_branch: string;
}>;

export type CanonicalEarningsCancellation = Readonly<{
	order_id: string;
	reason: string;
	event_ticker: string;
	ticker: string;
}>;

export type CanonicalEarningsDecision = Readonly<{
	status: "ready" | "skipped" | "blocked";
	reason: string;
	orders: readonly CanonicalEarningsOrder[];
	cancellations: readonly CanonicalEarningsCancellation[];
	diagnostics: Readonly<Record<string, unknown>>;
}>;

export type EarningsInputSnapshot = Readonly<{
	input_snapshot_id: `sha256:${string}`;
	algorithm_id: string;
	input_contract_version: string;
	canonical_input: unknown;
	quality: Readonly<Record<string, unknown>>;
}>;

export type EarningsEvaluation = Readonly<{
	lineage: EarningsLineage;
	inputSnapshot: EarningsInputSnapshot;
	runFacts: unknown;
	decision: CanonicalEarningsDecision;
}>;

export type ParseResult<T> =
	| Readonly<{ success: true; data: T }>
	| Readonly<{ success: false }>;

export interface EarningsAlgorithmDefinition<TInput, TConfig> {
	readonly algorithmId: string;
	readonly codeVersion: string;
	readonly inputContractVersion: string;
	readonly configSchemaVersion: string;
	readonly nativeTrigger: "book_change";
	parseInput(value: unknown): ParseResult<TInput>;
	parseConfig(value: unknown): ParseResult<TConfig>;
	decide(input: TInput, config: TConfig): CanonicalEarningsDecision;
	splitInput(input: TInput): { facts: unknown; runFacts: unknown };
	joinInput(facts: unknown, runFacts: unknown): TInput;
	readonly reasonClasses: Readonly<Record<string, AlgorithmReasonClass>>;
}

export type EarningsAssignmentIds = Readonly<{
	parsedConfig: ParseResult<unknown>;
	revisionValid: boolean;
	configHash: `sha256:${string}`;
	algorithmVersionId: `sha256:${string}`;
}>;

export function deriveEarningsAssignmentIds(args: {
	definition: EarningsAlgorithmDefinition<unknown, unknown>;
	config: unknown;
	implementationRevision: string;
}): EarningsAssignmentIds {
	const revisionValid = isGitSha40(args.implementationRevision);
	const parsedConfig = args.definition.parseConfig(args.config);
	const configHash = hashCanonical(
		parsedConfig.success
			? parsedConfig.data
			: { invalid_config_for: args.definition.algorithmId },
	);
	const algorithmVersionId = hashCanonical({
		algorithm_id: args.definition.algorithmId,
		implementation_revision: args.implementationRevision,
		code_version: args.definition.codeVersion,
		input_contract_version: args.definition.inputContractVersion,
		config_schema_version: args.definition.configSchemaVersion,
		config_hash: configHash,
	});
	return {
		parsedConfig,
		revisionValid,
		configHash,
		algorithmVersionId,
	};
}

export function invalidInputDecision(): CanonicalEarningsDecision {
	return {
		status: "blocked",
		reason: "invalid_input",
		orders: [],
		cancellations: [],
		diagnostics: {},
	};
}

export function evaluateEarningsAlgorithm<TInput, TConfig>(args: {
	definition: EarningsAlgorithmDefinition<TInput, TConfig>;
	input: unknown;
	config: unknown;
	implementationRevision: string;
	assignmentId: string;
	correlationId: string;
}): EarningsEvaluation {
	const erased = args.definition as unknown as EarningsAlgorithmDefinition<
		unknown,
		unknown
	>;
	const ids = deriveEarningsAssignmentIds({
		definition: erased,
		config: args.config,
		implementationRevision: args.implementationRevision,
	});
	const parsedInput = args.definition.parseInput(args.input);
	const split = parsedInput.success
		? args.definition.splitInput(parsedInput.data)
		: null;
	const canonicalInput = parsedInput.success
		? split
			? split.facts
			: parsedInput.data
		: { invalid_input_for: args.definition.algorithmId };
	const inputSnapshot: EarningsInputSnapshot = {
		input_snapshot_id: hashCanonical({
			algorithm_id: args.definition.algorithmId,
			input_contract_version: args.definition.inputContractVersion,
			canonical_input: canonicalInput,
		}),
		algorithm_id: args.definition.algorithmId,
		input_contract_version: args.definition.inputContractVersion,
		canonical_input: canonicalInput,
		quality: { validation: parsedInput.success ? "validated" : "invalid" },
	};
	const lineage = parseEarningsLineage({
		algorithm_id: args.definition.algorithmId,
		algorithm_version_id: ids.algorithmVersionId,
		config_hash: ids.configHash,
		input_snapshot_id: inputSnapshot.input_snapshot_id,
		assignment_id: args.assignmentId,
		correlation_id: args.correlationId,
	});
	if (!ids.revisionValid || !ids.parsedConfig.success || !parsedInput.success) {
		return {
			lineage,
			inputSnapshot,
			runFacts: split ? split.runFacts : null,
			decision: invalidInputDecision(),
		};
	}
	try {
		const joined = split
			? args.definition.joinInput(split.facts, split.runFacts)
			: parsedInput.data;
		const decision = args.definition.decide(
			joined,
			ids.parsedConfig.data as TConfig,
		);
		if (decision.status === "blocked" && decision.reason === "invalid_input") {
			return {
				lineage,
				inputSnapshot,
				runFacts: split ? split.runFacts : null,
				decision: invalidInputDecision(),
			};
		}
		return {
			lineage,
			inputSnapshot,
			runFacts: split ? split.runFacts : null,
			decision,
		};
	} catch {
		return {
			lineage,
			inputSnapshot,
			runFacts: split ? split.runFacts : null,
			decision: invalidInputDecision(),
		};
	}
}

/**
 * Compute a deterministic SHA-256 content digest over named UTF-8 file buffers.
 */
export function computeNamedContentSha256(
	entries: ReadonlyArray<{ readonly name: string; readonly content: string }>,
): `sha256:${string}` {
	const seen = new Set<string>();
	const sorted = [...entries].sort((a, b) =>
		Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
	);
	const hash = createHash("sha256");
	for (const entry of sorted) {
		if (seen.has(entry.name)) {
			throw new Error(`duplicate content entry name: ${entry.name}`);
		}
		seen.add(entry.name);
		hash.update(entry.name, "utf8");
		hash.update("\0");
		hash.update(entry.content, "utf8");
		hash.update("\0");
	}
	return `sha256:${hash.digest("hex")}`;
}

/**
 * Byte-identical canonical SHA-256 matching app/src/features/algorithms/contract.ts.
 * Rules: sorted UTF-16 object keys, omit undefined keys, non-finite numbers become strings,
 * -0 becomes 0, toJSON is never called (Date hashes as {}), top-level undefined/bigint throw.
 */
export function hashCanonical(value: unknown): `sha256:${string}` {
	const hash = createHash("sha256");
	if (value === null || typeof value !== "object") {
		hash.update(primitiveJson(value) as string);
		return `sha256:${hash.digest("hex")}`;
	}
	const sink: CanonicalSink = { hash, pieces: [], size: 0 };
	writeCanonical(sink, value);
	if (sink.pieces.length > 0) hash.update(sink.pieces.join(""));
	return `sha256:${hash.digest("hex")}`;
}

const CANONICAL_CHUNK_CHARS = 32_768;
const INSERTION_SORT_MAX_KEYS = 16;

interface CanonicalSink {
	readonly hash: ReturnType<typeof createHash>;
	readonly pieces: string[];
	size: number;
}

function emit(sink: CanonicalSink, piece: string): void {
	sink.pieces.push(piece);
	sink.size += piece.length;
	if (sink.size >= CANONICAL_CHUNK_CHARS) {
		sink.hash.update(sink.pieces.join(""));
		sink.pieces.length = 0;
		sink.size = 0;
	}
}

function primitiveJson(value: unknown): string | undefined {
	if (typeof value === "number" && !Number.isFinite(value)) {
		return JSON.stringify(String(value));
	}
	return JSON.stringify(value);
}

function writeCanonical(sink: CanonicalSink, value: unknown): void {
	if (value === null || typeof value !== "object") {
		const json = primitiveJson(value);
		emit(sink, json === undefined ? "undefined" : json);
		return;
	}
	if (Array.isArray(value)) {
		emit(sink, "[");
		for (let index = 0; index < value.length; index += 1) {
			if (index > 0) emit(sink, ",");
			if (!(index in value)) continue;
			const element: unknown = value[index];
			if (element !== null && typeof element === "object") {
				writeCanonical(sink, element);
				continue;
			}
			const json = primitiveJson(element);
			if (json !== undefined) emit(sink, json);
		}
		emit(sink, "]");
		return;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	let kept = 0;
	for (const key of keys) {
		if (record[key] !== undefined) keys[kept++] = key;
	}
	keys.length = kept;
	sortKeys(keys);
	emit(sink, "{");
	for (let index = 0; index < keys.length; index += 1) {
		const key = keys[index] as string;
		emit(
			sink,
			index > 0 ? `,${JSON.stringify(key)}:` : `${JSON.stringify(key)}:`,
		);
		writeCanonical(sink, record[key]);
	}
	emit(sink, "}");
}

function sortKeys(keys: string[]): void {
	if (keys.length > INSERTION_SORT_MAX_KEYS) {
		keys.sort();
		return;
	}
	for (let index = 1; index < keys.length; index += 1) {
		const key = keys[index] as string;
		let slot = index - 1;
		while (slot >= 0 && (keys[slot] as string) > key) {
			keys[slot + 1] = keys[slot] as string;
			slot -= 1;
		}
		keys[slot + 1] = key;
	}
}
