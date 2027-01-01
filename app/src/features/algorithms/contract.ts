// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/contract`
 * Purpose: Pure, family-agnostic algorithm plugin contract, lineage identity,
 *   deterministic hashing, and `evaluateAlgorithm` evaluation envelope.
 * Scope: Zero I/O, zero DB/env/clock/logging/executor imports, zero family imports.
 * Invariants:
 *   - SAME_INPUT_SAME_OUTPUT — evaluation is deterministic and side-effect free.
 *   - VENUE_BLIND_DECISION — output names economic actions only.
 *   - INVALID_FACTS_FAIL_CLOSED — invalid inputs or config return blocked.
 * Side-effects: none.
 * Links: story.5042, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import type {
	AlgorithmMarketTrace,
	AlgorithmMarketTraceInput,
} from "./market-trace-types";

export const ALGORITHM_FAMILY_IDS = [
	"market-maker",
	"late-settle",
	"rewards-maker",
	"metar-lock",
	"weather-parity",
	"macro-parity",
] as const;

export type AlgorithmFamilyId = (typeof ALGORITHM_FAMILY_IDS)[number];

export const POLY_ALGORITHM_IDS = [
	// Target-free family (task.1791071059): no target wallet, no fill trigger.
	"poly.late-settle",
	// Independent (target-free) family, task.1791071054: two-sided post-only quotes.
	"poly.market-maker.two-sided",
	// Independent (target-free) Liquidity Rewards MM-A family, task.1791071339.
	"poly.rewards-maker",
	// Independent (target-free) METAR post-observation lock family, story.5073.
	"poly.metar-lock",
	// Independent (target-free) exact-ICAO shifted-Kalshi weather parity family, story.5077.
	"poly.weather-parity",
	// Independent (target-free) US macro Kalshi cumulative-survival parity family, story.5078.
	"poly.macro-parity",
] as const;

export type PolyAlgorithmId = (typeof POLY_ALGORITHM_IDS)[number];

/**
 * Algorithm ids that old stored rows (orders, decisions, fills, lineage) carry
 * from the deleted copy-trade family (task.1791071283). Readers of stored rows
 * may recognize these literals; nothing registers, runs or accepts them.
 */
export const LEGACY_COPY_MIRROR_ALGORITHM_IDS = [
	"poly.copy-mirror.min-bet",
	"poly.copy-mirror.target-percentile",
	"poly.copy-mirror.target-percentile-scaled",
	"poly.copy-mirror.fill-exact",
	"poly.copy-mirror.position-gap",
] as const;

export type LegacyCopyMirrorAlgorithmId =
	(typeof LEGACY_COPY_MIRROR_ALGORITHM_IDS)[number];

/**
 * Reason classes (poly-algorithm-contract §Reason classes, task.1791071228).
 * `acting`: the plan quotes, places or cancels by its rules. `expected_hold`: the
 * algorithm waits by its own rule on good facts. `failure`: it cannot decide on
 * good facts, or Poly is too slow to act. A family maps every reason code it emits.
 */
export const ALGORITHM_REASON_CLASSES = [
	"acting",
	"expected_hold",
	"failure",
] as const;

export type AlgorithmReasonClass = (typeof ALGORITHM_REASON_CLASSES)[number];

/** A saved decision's class: a reason class, or `unclassified` when no family map covers it. */
export type AlgorithmDecisionClass = AlgorithmReasonClass | "unclassified";

/**
 * Registered native trigger kinds (poly-algorithm-contract §Required input
 * envelope). `book_change` fires on a book frame for either outcome token, an
 * owned order's fill or cancel, or a game-state change.
 */
export type AlgorithmTriggerKind = "book_change";

export type AlgorithmControlSurfaceKind =
	| "account_algorithm_control"
	| "lane_assignment"
	| "planner_only";

export type AlgorithmControlDescriptor = Readonly<{
	family: AlgorithmFamilyId;
	controlSurface: AlgorithmControlSurfaceKind;
	capabilityIds: readonly string[];
	targetMode: "independent";
	supportsAccountWrite: boolean;
}>;

export const AlgorithmLineageSchema = z
	.object({
		algorithm_id: z.enum(POLY_ALGORITHM_IDS),
		algorithm_version_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		config_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		input_snapshot_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		assignment_id: z.string().min(1),
		correlation_id: z.string().min(1),
	})
	.strict();

export type AlgorithmLineage = z.infer<typeof AlgorithmLineageSchema>;

export type CanonicalAlgorithmOrder = Readonly<{
	market_id: string;
	condition_id: string | null;
	token_id: string;
	outcome: string | null;
	side: "BUY" | "SELL";
	size_usdc: number;
	shares: number | null;
	limit_price: number;
	position_branch: string | null;
}>;

export type CanonicalAlgorithmCancellation = Readonly<{
	order_id: string;
	reason: string;
	condition_id: string | null;
	token_id: string | null;
}>;

export type CanonicalAlgorithmDecision = Readonly<{
	status: "ready" | "skipped" | "blocked";
	reason: string;
	orders: readonly CanonicalAlgorithmOrder[];
	cancellations: readonly CanonicalAlgorithmCancellation[];
	diagnostics: Readonly<Record<string, unknown>>;
}>;

export type AlgorithmEvaluation = Readonly<{
	lineage: AlgorithmLineage;
	inputSnapshot: AlgorithmInputSnapshot;
	/**
	 * Per-run observations (clock, quotes, refresh stamps) that the input id does
	 * not hash. `null` when the family hashes its whole input. Replay rebuilds the
	 * planner input with the definition's `joinInput(canonical_input, runFacts)`.
	 */
	runFacts: unknown;
	decision: CanonicalAlgorithmDecision;
}>;

/** Immutable, content-addressed planner evidence persisted before dispatch. */
export type AlgorithmInputSnapshot = Readonly<{
	input_snapshot_id: `sha256:${string}`;
	algorithm_id: PolyAlgorithmId;
	input_contract_version: string;
	canonical_input: unknown;
	quality: Readonly<Record<string, unknown>>;
}>;

export type ParseResult<T> =
	| Readonly<{ success: true; data: T }>
	| Readonly<{ success: false }>;

export interface AlgorithmDefinition<TInput, TConfig> {
	readonly algorithmId: PolyAlgorithmId;
	readonly codeVersion: string;
	readonly inputContractVersion: string;
	readonly configSchemaVersion: string;
	/** Native trigger; set by families registered after the trigger list existed. */
	readonly nativeTrigger?: AlgorithmTriggerKind;
	parseInput(value: unknown): ParseResult<TInput>;
	parseConfig(value: unknown): ParseResult<TConfig>;
	decide(input: TInput, config: TConfig): CanonicalAlgorithmDecision;
	/**
	 * Optional. Splits a validated input into hashed decision facts and per-run
	 * facts. Both or neither of `splitInput` and `joinInput` must exist.
	 * `evaluateAlgorithm` decides on `joinInput(facts, runFacts)`, so a replay that
	 * joins stored facts reads the same bytes as the run did. A runtime may decide
	 * on the validated input instead (`decideValidated` without a split) only when
	 * a CI test proves `join(split(input))` strictly equals `input` and decides the
	 * same plan.
	 */
	splitInput?(input: TInput): { facts: unknown; runFacts: unknown };
	joinInput?(facts: unknown, runFacts: unknown): TInput;
	/**
	 * Optional. Class of every reason code `decide` can return (§Reason classes).
	 * A family declares it with `satisfies Record<Reason, AlgorithmReasonClass>`
	 * so a new reason cannot ship unclassified. Absent: every reason reads `unclassified`.
	 */
	readonly reasonClasses?: Readonly<Record<string, AlgorithmReasonClass>>;
	/**
	 * Optional. Pure deterministic TradingView-style market-trace projection
	 * (`algo-market-trace/v1`) rendered from saved facts and effective config.
	 */
	projectMarketTrace?(input: AlgorithmMarketTraceInput): AlgorithmMarketTrace;
}

export type RegisteredAlgorithmDefinition = AlgorithmDefinition<
	unknown,
	unknown
>;

export interface AlgorithmPlugin {
	readonly family: AlgorithmFamilyId;
	readonly control: AlgorithmControlDescriptor;
	readonly definitions: Readonly<
		Partial<Record<PolyAlgorithmId, RegisteredAlgorithmDefinition>>
	>;
}

export function schemaParser<T>(
	schema: z.ZodType<T>,
): (value: unknown) => ParseResult<T> {
	return (value) => {
		const parsed = schema.safeParse(value);
		return parsed.success
			? { success: true, data: parsed.data }
			: { success: false };
	};
}

/**
 * The assignment ids: they depend only on the config and the build, so a
 * runtime with a fixed config derives them once (poly-algorithm-contract,
 * Canonical bytes, Ids on demand). An invalid config or revision hashes the
 * same placeholder or raw string it always did.
 */
export type AssignmentIds = Readonly<{
	parsedConfig: ParseResult<unknown>;
	/** True when the implementation revision is a 40-hex Git SHA. */
	revisionValid: boolean;
	configHash: `sha256:${string}`;
	algorithmVersionId: `sha256:${string}`;
}>;

export function deriveAssignmentIds(args: {
	definition: RegisteredAlgorithmDefinition;
	config: unknown;
	/** Exact deployed/local Git SHA supplied by the runtime composition root. */
	implementationRevision: string;
}): AssignmentIds {
	const implementationRevision = z
		.string()
		.regex(/^[a-f0-9]{40}$/)
		.safeParse(args.implementationRevision);
	const parsedConfig = args.definition.parseConfig(args.config);
	const configHash = hashCanonical(
		parsedConfig.success
			? parsedConfig.data
			: { invalid_config_for: args.definition.algorithmId },
	);
	const algorithmVersionId = hashCanonical({
		algorithm_id: args.definition.algorithmId,
		implementation_revision: implementationRevision.success
			? implementationRevision.data
			: args.implementationRevision,
		code_version: args.definition.codeVersion,
		input_contract_version: args.definition.inputContractVersion,
		config_schema_version: args.definition.configSchemaVersion,
		config_hash: configHash,
	});
	return {
		parsedConfig,
		revisionValid: implementationRevision.success,
		configHash,
		algorithmVersionId,
	};
}

/** The hashed decision facts and per-run facts of one validated input. */
export type SplitInput = Readonly<{ facts: unknown; runFacts: unknown }>;

/** The split of a validated input, or null for a family that hashes its whole input. */
export function splitValidatedInput(
	definition: RegisteredAlgorithmDefinition,
	parsedInput: ParseResult<unknown>,
): SplitInput | null {
	return parsedInput.success && definition.splitInput && definition.joinInput
		? definition.splitInput(parsedInput.data)
		: null;
}

/**
 * The stored input snapshot and its run facts: the one place the snapshot id is
 * hashed. A row or log line that carries the id calls this; nothing else does.
 */
export function deriveInputSnapshot(
	definition: RegisteredAlgorithmDefinition,
	parsedInput: ParseResult<unknown>,
	split: SplitInput | null = splitValidatedInput(definition, parsedInput),
): Readonly<{ inputSnapshot: AlgorithmInputSnapshot; runFacts: unknown }> {
	const canonicalInput = parsedInput.success
		? split
			? split.facts
			: parsedInput.data
		: { invalid_input_for: definition.algorithmId };
	const inputSnapshot: AlgorithmInputSnapshot = {
		input_snapshot_id: hashCanonical({
			algorithm_id: definition.algorithmId,
			input_contract_version: definition.inputContractVersion,
			canonical_input: canonicalInput,
		}),
		algorithm_id: definition.algorithmId,
		input_contract_version: definition.inputContractVersion,
		canonical_input: canonicalInput,
		quality: { validation: parsedInput.success ? "validated" : "invalid" },
	};
	return { inputSnapshot, runFacts: split ? split.runFacts : null };
}

/** The lineage of one evaluation: assignment ids, snapshot id and the run's own ids. */
export function buildLineage(args: {
	definition: RegisteredAlgorithmDefinition;
	ids: AssignmentIds;
	inputSnapshot: AlgorithmInputSnapshot;
	assignmentId: string;
	correlationId: string;
}): AlgorithmLineage {
	return AlgorithmLineageSchema.parse({
		algorithm_id: args.definition.algorithmId,
		algorithm_version_id: args.ids.algorithmVersionId,
		config_hash: args.ids.configHash,
		input_snapshot_id: args.inputSnapshot.input_snapshot_id,
		assignment_id: args.assignmentId,
		correlation_id: args.correlationId,
	});
}

/** The decision of an invalid config, revision or input, or of a `decide` that threw. */
export function invalidInputDecision(
	detail?: string,
): CanonicalAlgorithmDecision {
	return {
		status: "blocked",
		reason: "invalid_input",
		orders: [],
		cancellations: [],
		diagnostics:
			typeof detail === "string" && detail.trim().length > 0
				? { detail: detail.trim() }
				: {},
	};
}

/**
 * Decide on a validated input. With a `split` the family decides on
 * `joinInput(facts, runFacts)`; without one it decides on the validated input
 * as is. A throw, or a `blocked`/`invalid_input` decision, reads as
 * `invalidInputDecision()`.
 */
export function decideValidated(args: {
	definition: RegisteredAlgorithmDefinition;
	input: unknown;
	split: SplitInput | null;
	config: unknown;
}): CanonicalAlgorithmDecision {
	try {
		const decision = args.definition.decide(
			args.split && args.definition.joinInput
				? args.definition.joinInput(args.split.facts, args.split.runFacts)
				: args.input,
			args.config,
		);
		if (decision.status === "blocked" && decision.reason === "invalid_input") {
			const detail =
				typeof decision.diagnostics?.detail === "string"
					? decision.diagnostics.detail
					: undefined;
			return invalidInputDecision(detail);
		}
		return decision;
	} catch {
		return invalidInputDecision();
	}
}

export function evaluateAlgorithm(args: {
	definition: RegisteredAlgorithmDefinition;
	input: unknown;
	config: unknown;
	/** Exact deployed/local Git SHA supplied by the runtime composition root. */
	implementationRevision: string;
	assignmentId: string;
	correlationId: string;
}): AlgorithmEvaluation {
	const ids = deriveAssignmentIds({
		definition: args.definition,
		config: args.config,
		implementationRevision: args.implementationRevision,
	});
	const parsedInput = args.definition.parseInput(args.input);
	const split = splitValidatedInput(args.definition, parsedInput);
	const { inputSnapshot, runFacts } = deriveInputSnapshot(
		args.definition,
		parsedInput,
		split,
	);
	const lineage = buildLineage({
		definition: args.definition,
		ids,
		inputSnapshot,
		assignmentId: args.assignmentId,
		correlationId: args.correlationId,
	});
	if (!ids.revisionValid || !ids.parsedConfig.success || !parsedInput.success) {
		return {
			lineage,
			inputSnapshot,
			runFacts,
			decision: invalidInputDecision(),
		};
	}
	return {
		lineage,
		inputSnapshot,
		runFacts,
		decision: decideValidated({
			definition: args.definition,
			input: parsedInput.data,
			split,
			config: ids.parsedConfig.data,
		}),
	};
}

export type AlgorithmTraceDigests = Readonly<{
	traceDigest: `sha256:${string}`;
	imageSha256: `sha256:${string}`;
}>;

/** Content-addressed digests binding an `AlgorithmMarketTrace` and its rendered SVG bytes. */
export function computeAlgorithmTraceDigests(
	trace: AlgorithmMarketTrace,
	svg: string,
): AlgorithmTraceDigests {
	const traceDigest = hashCanonical(trace);
	const imageSha256 =
		`sha256:${createHash("sha256").update(svg, "utf8").digest("hex")}` as const;
	return { traceDigest, imageSha256 };
}

/**
 * Canonical sha256 of a value. The bytes are frozen (poly-algorithm-contract, Canonical bytes):
 * persisted `config_hash`, `input_snapshot_id` and version ids are joined by read models.
 * bug.5257: the walk streams pieces into the hash in ~32 KB chunks instead of building nested
 * strings, so a maker input with hundreds of book frames no longer allocates per-level copies.
 */
export function hashCanonical(value: unknown): `sha256:${string}` {
	const hash = createHash("sha256");
	if (value === null || typeof value !== "object") {
		// Same throw as before for a top-level undefined, function or symbol (update(undefined)).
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

/** JSON text of a non-object, or undefined for undefined, functions and symbols. */
function primitiveJson(value: unknown): string | undefined {
	if (typeof value === "number" && !Number.isFinite(value)) {
		return JSON.stringify(String(value));
	}
	return JSON.stringify(value);
}

function writeCanonical(sink: CanonicalSink, value: unknown): void {
	if (value === null || typeof value !== "object") {
		const json = primitiveJson(value);
		// Inside an object a function or symbol value prints as the text "undefined".
		emit(sink, json === undefined ? "undefined" : json);
		return;
	}
	if (Array.isArray(value)) {
		emit(sink, "[");
		for (let index = 0; index < value.length; index += 1) {
			if (index > 0) emit(sink, ",");
			if (!(index in value)) continue; // a hole joins as an empty slot
			const element: unknown = value[index];
			if (element !== null && typeof element === "object") {
				writeCanonical(sink, element);
				continue;
			}
			const json = primitiveJson(element);
			if (json !== undefined) emit(sink, json); // undefined, function, symbol: empty slot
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

/** In place, UTF-16 code-unit order: the same order as Array.prototype.sort() on strings. */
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
