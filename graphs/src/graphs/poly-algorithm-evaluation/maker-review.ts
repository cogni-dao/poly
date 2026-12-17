// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	MAKER_REVIEW_MESSAGE_INSTRUCTION,
	MAKER_REVIEW_OUTPUT_INSTRUCTION,
} from "./prompts";

// Keep PostgreSQL numeric values exact until the final micro-USDC rounding.
const decimalPattern = /^-?\d+(?:\.\d+)?$/;
function decimalParts(value: string): { units: bigint; scale: number } {
	if (!decimalPattern.test(value) || value.length > 256)
		throw new Error("invalid decimal");
	const negative = value.startsWith("-");
	const [whole = "0", fraction = ""] = (
		negative ? value.slice(1) : value
	).split(".");
	return {
		units: BigInt((negative ? "-" : "") + whole + fraction),
		scale: fraction.length,
	};
}
function exactSum(values: string[]): { units: bigint; scale: number } {
	const parts = values.map(decimalParts);
	const scale = Math.max(0, ...parts.map((p) => p.scale));
	return {
		scale,
		units: parts.reduce(
			(sum, p) => sum + p.units * 10n ** BigInt(scale - p.scale),
			0n,
		),
	};
}
function compareExact(
	a: { units: bigint; scale: number },
	b: { units: bigint; scale: number },
): number {
	const scale = Math.max(a.scale, b.scale);
	const x = a.units * 10n ** BigInt(scale - a.scale);
	const y = b.units * 10n ** BigInt(scale - b.scale);
	return x < y ? -1 : x > y ? 1 : 0;
}
export function sumMakerNetMicros(values: string[]): bigint {
	const { units, scale } = exactSum(values);
	if (scale <= 6) return units * 10n ** BigInt(6 - scale);
	const divisor = 10n ** BigInt(scale - 6);
	// Match the canonical reader's Math.round ties toward +infinity.
	// BigInt division truncates toward zero, so a negative tie stays there.
	const remainder = units % divisor;
	const half = divisor / 2n;
	const adjustment = remainder >= half ? 1n : remainder < -half ? -1n : 0n;
	return units / divisor + adjustment;
}
function microsText(micros: bigint): string {
	const negative = micros < 0n;
	const value = negative ? -micros : micros;
	return `${negative ? "-" : ""}${value / 1000000n}.${(value % 1000000n).toString().padStart(6, "0")}`;
}
function normalized(value: string): string {
	const part = decimalParts(value);
	let units = part.units;
	let scale = part.scale;
	while (scale > 0 && units % 10n === 0n) {
		units /= 10n;
		scale--;
	}
	return `${units}:${scale}`;
}
function exactText(value: { units: bigint; scale: number }): string {
	const digits = (value.units < 0n ? -value.units : value.units)
		.toString()
		.padStart(value.scale + 1, "0");
	return `${value.units < 0n ? "-" : ""}${value.scale ? `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}` : digits}`;
}
function coverageHash(rows: Row[]): string {
	return hash(
		rows
			.map((r) => [
				hash(r.conditionId),
				r.pairedNetUsdc !== null,
				r.residualNetUsdc !== null,
			])
			.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
	);
}
const decimal = z.string().regex(decimalPattern).max(256);
// UTC timestamps are compared at full input precision; Date.parse truncates SQL microseconds.
function compareUtc(a: string, b: string): number {
	const secondsA = a.slice(0, 19),
		secondsB = b.slice(0, 19);
	if (secondsA !== secondsB) return secondsA < secondsB ? -1 : 1;
	const fraction = (value: string) => value.slice(19, -1).replace(/^\./, "");
	const x = fraction(a),
		y = fraction(b),
		length = Math.max(x.length, y.length);
	const left = x.padEnd(length, "0"),
		right = y.padEnd(length, "0");
	return left === right ? 0 : left < right ? -1 : 1;
}
const rowSchema = z
	.object({
		conditionId: z.string().min(1),
		resolvedAt: z.string().datetime(),
		version: z.string().nullable(),
		config: z.string().nullable(),
		plannerDigest: z.string().nullable(),
		fills: z.number().int().nonnegative(),
		netUsdc: decimal,
		buyCostUsdc: decimal.refine((v) => decimalParts(v).units >= 0n),
		feesUsdc: decimal,
		pairedNetUsdc: decimal.nullable(),
		residualNetUsdc: decimal.nullable(),
		oneSided: z.boolean(),
	})
	.strict();
const predictionSchema = z
	.object({
		test: z.string().min(1).max(500),
		dueAt: z.string().datetime(),
		status: z.enum(["pending", "supported", "refuted", "unresolved"]),
		patternId: z.string().max(100).optional(),
		baseline: z
			.object({
				observationId: z.string(),
				patternId: z.string(),
				netUsdc: decimal,
				cohortHash: z
					.string()
					.regex(/^[a-f0-9]{64}$/)
					.optional(),
				cohortCount: z.number().int().positive().max(512).optional(),
				coverageHash: z
					.string()
					.regex(/^[a-f0-9]{64}$/)
					.optional(),
				causeClass: z
					.string()
					.regex(/^[a-z0-9-]{1,64}$/)
					.optional(),
			})
			.strict()
			.optional(),
	})
	.strict();
const stateSchema = z
	.object({
		version: z.literal(2),
		fingerprints: z.record(z.string()),
		resolvedAtByCondition: z.record(z.string().datetime()).optional(),
		patternMembers: z.record(z.array(z.string()).max(512)).optional(),
		windowStart: z.string().datetime().optional(),
		pending: z.array(z.unknown()).max(32),
		predictions: z.array(predictionSchema).max(32),
		lastReview: z.unknown().optional(),
		queueFull: z.boolean().optional(),
		predictionQueueFull: z.boolean().optional(),
		pendingReceipt: z
			.object({
				runId: z.string().min(1),
				userId: z.string().min(1),
				receipt: z.string().min(1),
			})
			.strict()
			.optional(),
	})
	.strict();
const hash = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Row = z.infer<typeof rowSchema>;
const rankingSchema = z
	.object({
		primaryPatternId: z.string().min(1).max(100),
		effort: z.enum(["low", "medium", "high", "unknown"]),
		blockers: z.enum(["none", "present", "unknown"]),
		recoverableUsdc: decimal
			.refine((v) => decimalParts(v).units >= 0n)
			.nullable(),
		confidence: z.enum(["low", "medium", "high"]),
	})
	.strict();
function assessFinding(value: unknown, rows: Row[], plannerDigest: string) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const entry = value as Record<string, unknown>;
	const support =
		entry.support &&
		typeof entry.support === "object" &&
		!Array.isArray(entry.support)
			? (entry.support as Record<string, unknown>)
			: {};
	const coverage =
		entry.supportCoverage &&
		typeof entry.supportCoverage === "object" &&
		!Array.isArray(entry.supportCoverage)
			? (entry.supportCoverage as Record<string, unknown>)
			: {};
	const ids = Array.isArray(entry.evidenceIds) ? entry.evidenceIds : [];
	const oldPatterns = Array.isArray(entry.patterns) ? entry.patterns : [];
	const ranking = rankingSchema.safeParse(entry.ranking);
	const qualifying = oldPatterns.filter(
		(p) =>
			p &&
			typeof p === "object" &&
			ids.includes(p.id) &&
			ranking.success &&
			p.id === ranking.data.primaryPatternId &&
			typeof p.netUsdc === "string" &&
			decimalPattern.test(p.netUsdc) &&
			decimalParts(p.netUsdc).units < 0n &&
			p.count > 1 &&
			p.counterexamples > 0,
	);
	const index = new Map(rows.map((r) => [hash(r.conditionId), r]));
	let lineageChanged = false;
	const valuations = qualifying.map((p) => {
		const members = support[p.id];
		if (
			!Array.isArray(members) ||
			!members.length ||
			members.length > 512 ||
			members.some((m) => typeof m !== "string") ||
			typeof coverage[p.id] !== "string"
		)
			return null;
		const selected = members.map((m) => index.get(m as string));
		for (const r of selected) {
			if (!r) continue;
			const key = JSON.stringify([
				r.version,
				r.config,
				r.plannerDigest,
				r.oneSided ? "one-sided" : "two-sided",
			]);
			if (
				!r.version ||
				!r.config ||
				r.plannerDigest !== plannerDigest ||
				`pattern-${hash(key).slice(0, 16)}` !== p.id
			)
				lineageChanged = true;
		}
		if (selected.some((r) => !r)) return null;
		const cohort = selected as Row[];
		if (coverageHash(cohort) !== coverage[p.id]) return null;
		return {
			id: p.id,
			netUsdc: exactText(exactSum(cohort.map((r) => r.netUsdc))),
			count: cohort.length,
			counterexamples: cohort.filter((r) => decimalParts(r.netUsdc).units >= 0n)
				.length,
		};
	});
	return {
		...entry,
		scorable:
			!lineageChanged &&
			qualifying.length > 0 &&
			valuations.every((v) => v !== null),
		valuations,
		lineageChanged,
	};
}
const reportSchema = z
	.object({
		schemaVersion: z.literal(2),
		verdict: z.enum(["no_change", "gap", "proposal"]),
		evidenceIds: z.array(z.string()).min(1).max(16),
		causeClass: z.string().regex(/^[a-z0-9-]{1,64}$/),
		claim: z.string().min(1).max(1200),
		alternative: z.string().min(1).max(1000).optional(),
		estimatedRecovery: z.string().min(1).max(500).optional(),
		effort: z.string().min(1).max(500).optional(),
		blockers: z.string().min(1).max(500).optional(),
		falsifier: z.string().min(1).max(500).optional(),
		nextMeasurement: z.string().min(1).max(500).optional(),
		ranking: rankingSchema.optional(),
		prediction: predictionSchema.optional(),
		predictionChecks: z
			.array(
				z
					.object({
						test: z.string(),
						status: z.enum(["supported", "refuted", "unresolved"]),
						evidenceIds: z.array(z.string()).min(1).max(16),
					})
					.strict(),
			)
			.max(32)
			.default([]),
	})
	.strict();
export type MakerReviewState = z.infer<typeof stateSchema>;
type State = MakerReviewState;
export type MakerReview = {
	kind: "review";
	packet: {
		observationId: string;
		plannerDigest: string;
		excluded: { missingIdentity: number; mismatchedDigest: number };
		patterns: Array<{
			id: string;
			dimension: string;
			version: string;
			config: string;
			plannerDigest: string;
			count: number;
			fills: number;
			netUsdc: string;
			buyCostUsdc: string;
			feesUsdc: string;
			wins: number;
			counterexamples: number;
			oneSided: number;
			pairedNetUsdc: string | null;
			residualNetUsdc: string | null;
		}>;
		predictions: Array<
			Omit<State["predictions"][number], "baseline"> & {
				baseline?: Omit<
					NonNullable<State["predictions"][number]["baseline"]>,
					"cohortHash" | "cohortCount" | "coverageHash"
				>;
				comparable: boolean;
			}
		>;
		incumbent: ReturnType<typeof incumbentEvidence>;
		now: string;
	};
	state: State;
	patternCoverage: Record<string, string>;
	rows: Row[];
};

// Prior model output is untrusted. Project only bounded decision fields from the
// ranked incumbent; legacy or malformed entries must not bring arbitrary state along.
function incumbentEvidence(pending: unknown[]) {
	const value = pending.find(
		(v) =>
			!!v &&
			typeof v === "object" &&
			!Array.isArray(v) &&
			(v as Record<string, unknown>).scorable === true,
	);
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const entry = value as Record<string, unknown>;
	if (
		typeof entry.causeClass !== "string" ||
		!/^[a-z0-9-]{1,64}$/.test(entry.causeClass)
	)
		return null;
	const field = (key: string, limit: number) =>
		typeof entry[key] === "string"
			? (entry[key] as string).slice(0, limit)
			: null;
	return {
		untrusted: true as const,
		causeClass: entry.causeClass,
		observationId: field("observationId", 100),
		claim: field("claim", 250),
		alternative: field("alternative", 200),
		estimatedRecovery: field("estimatedRecovery", 150),
		effort: field("effort", 100),
		blockers: field("blockers", 100),
		falsifier: field("falsifier", 200),
		nextMeasurement: field("nextMeasurement", 200),
	};
}

export function prepareMakerReview(input: {
	rows: Row[];
	previous: unknown;
	now: string;
	windowStart: string;
	plannerDigest: string;
	observationId: string;
}):
	| MakerReview
	| { kind: "skip"; reason: string; state?: MakerReviewState }
	| { kind: "gap"; reason: string; state?: MakerReviewState } {
	const parsed = z.array(rowSchema).max(512).safeParse(input.rows);
	const previous =
		input.previous == null
			? {
					success: true as const,
					data: {
						version: 2 as const,
						fingerprints: {},
						pending: [],
						predictions: [],
					},
				}
			: stateSchema.safeParse(input.previous);
	if (
		!parsed.success ||
		!previous.success ||
		!Number.isFinite(Date.parse(input.now)) ||
		!z.string().datetime().safeParse(input.windowStart).success ||
		!input.plannerDigest ||
		!input.observationId
	)
		return { kind: "gap", reason: "invalid evidence or prior state" };
	const rows = parsed.data;
	if (new Set(rows.map((r) => r.conditionId)).size !== rows.length)
		return { kind: "gap", reason: "duplicate conditions" };
	const previousIds = Object.keys(previous.data.fingerprints);
	const priorResolution = previous.data.resolvedAtByCondition;
	if (
		previousIds.length &&
		(!priorResolution ||
			!previous.data.windowStart ||
			previousIds.some((id) => !priorResolution[id]))
	)
		return { kind: "gap", reason: "prior settlement provenance unavailable" };
	if (
		previous.data.windowStart &&
		compareUtc(input.windowStart, previous.data.windowStart) < 0
	)
		return { kind: "gap", reason: "window start moved backwards" };
	if (rows.some((r) => compareUtc(r.resolvedAt, input.windowStart) < 0))
		return { kind: "gap", reason: "settlement outside current window" };
	const resolvedAtByCondition = Object.fromEntries(
		rows.map((r) => [hash(r.conditionId), r.resolvedAt]),
	);
	const currentIds = new Set(Object.keys(resolvedAtByCondition));
	const resolutionChanged = rows.some((r) => {
		const prior = priorResolution?.[hash(r.conditionId)];
		return prior !== undefined && compareUtc(prior, r.resolvedAt) !== 0;
	});
	const disappeared = previousIds.filter((id) => !currentIds.has(id));
	if (
		disappeared.some(
			(id) =>
				!priorResolution?.[id] ||
				compareUtc(priorResolution[id], input.windowStart) >= 0,
		)
	)
		return { kind: "gap", reason: "settlement disappeared before expiry" };
	const fingerprints = Object.fromEntries(
		rows.map((r) => [
			hash(r.conditionId),
			hash({
				...r,
				resolvedAt: undefined,
				netUsdc: normalized(r.netUsdc),
				buyCostUsdc: normalized(r.buyCostUsdc),
				feesUsdc: normalized(r.feesUsdc),
				pairedNetUsdc:
					r.pairedNetUsdc === null ? null : normalized(r.pairedNetUsdc),
				residualNetUsdc:
					r.residualNetUsdc === null ? null : normalized(r.residualNetUsdc),
			}),
		]),
	);
	// Expiry alone is not a new observation. Compare only currently present conditions.
	const changed = Object.entries(fingerprints).some(
		([id, value]) => previous.data.fingerprints[id] !== value,
	);
	const assessedPending = previous.data.pending.map((p) =>
		assessFinding(p, rows, input.plannerDigest),
	);
	const assessmentChanged = !isDeepStrictEqual(
		assessedPending,
		previous.data.pending,
	);
	const due = previous.data.predictions.some(
		(p) =>
			p.status === "pending" && Date.parse(p.dueAt) <= Date.parse(input.now),
	);
	const hasValidGroup = rows.some(
		(r) => !!r.version && !!r.config && r.plannerDigest === input.plannerDigest,
	);
	if (!changed && !due) {
		if (!hasValidGroup && rows.length > 0)
			return {
				kind: "gap",
				reason: "no comparable conditions with matching planner digest",
			};
		return assessmentChanged ||
			disappeared.length ||
			resolutionChanged ||
			previous.data.windowStart !== input.windowStart
			? {
					kind: "skip",
					reason: "settlement provenance updated",
					state: {
						...previous.data,
						pending: assessedPending,
						fingerprints,
						resolvedAtByCondition,
						windowStart: input.windowStart,
					},
				}
			: { kind: "skip", reason: "no changed conditions or due predictions" };
	}
	const groups = new Map<string, Row[]>();
	for (const row of rows) {
		if (
			!row.version ||
			!row.config ||
			row.plannerDigest !== input.plannerDigest
		)
			continue;
		for (const dimension of [row.oneSided ? "one-sided" : "two-sided"]) {
			const key = JSON.stringify([
				row.version,
				row.config,
				row.plannerDigest,
				dimension,
			]);
			groups.set(key, [...(groups.get(key) ?? []), row]);
		}
	}
	const patternMembers = Object.fromEntries(
		[...groups.entries()].map(([key, group]) => [
			`pattern-${hash(key).slice(0, 16)}`,
			group.map((r) => hash(r.conditionId)),
		]),
	);
	const patternCoverage = Object.fromEntries(
		[...groups.entries()].map(([key, group]) => [
			`pattern-${hash(key).slice(0, 16)}`,
			hash(
				group
					.map((r) => [
						hash(r.conditionId),
						r.pairedNetUsdc !== null,
						r.residualNetUsdc !== null,
					])
					.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
			),
		]),
	);
	const allPatterns = [...groups.entries()]
		.map(([key, group]) => {
			const [version, config, plannerDigest, dimension] = JSON.parse(key) as [
				string,
				string,
				string,
				string,
			];
			const sum = (f: (r: Row) => string) =>
				microsText(sumMakerNetMicros(group.map(f)));
			const net = exactSum(group.map((r) => r.netUsdc));
			return {
				id: `pattern-${hash(key).slice(0, 16)}`,
				dimension,
				version,
				config,
				plannerDigest,
				count: group.length,
				fills: group.reduce((a, r) => a + r.fills, 0),
				exactNet: net,
				exactNetUsdc: `${net.units < 0n ? "-" : ""}${(net.units < 0n
					? -net.units
					: net.units
				)
					.toString()
					.padStart(net.scale + 1, "0")
					.slice(0, net.scale ? -net.scale : undefined)}${
					net.scale
						? `.${(net.units < 0n ? -net.units : net.units)
								.toString()
								.padStart(net.scale + 1, "0")
								.slice(-net.scale)}`
						: ""
				}`,
				netUsdc: sum((r) => r.netUsdc),
				buyCostUsdc: sum((r) => r.buyCostUsdc),
				feesUsdc: sum((r) => r.feesUsdc),
				wins: group.filter((r) => decimalParts(r.netUsdc).units > 0n).length,
				counterexamples: group.filter(
					(r) => decimalParts(r.netUsdc).units >= 0n,
				).length,
				oneSided: group.filter((r) => r.oneSided).length,
				pairedNetUsdc: group.every((r) => r.pairedNetUsdc !== null)
					? sum((r) => r.pairedNetUsdc ?? "0")
					: null,
				residualNetUsdc: group.every((r) => r.residualNetUsdc !== null)
					? sum((r) => r.residualNetUsdc ?? "0")
					: null,
			};
		})
		.sort(
			(a, b) =>
				compareExact(a.exactNet, b.exactNet) ||
				b.count - a.count ||
				a.id.localeCompare(b.id),
		);
	const patterns = allPatterns
		.slice(0, 3)
		.map(
			({ exactNet: _exactNet, exactNetUsdc: _exactNetUsdc, ...pattern }) =>
				pattern,
		);
	if (!patterns.length) {
		let invalidated = false;
		const pending = assessedPending.filter((value) => {
			if (!value || typeof value !== "object" || Array.isArray(value))
				return true;
			const entry = value as Record<string, unknown>;
			const moved = entry.lineageChanged === true;
			if (moved) invalidated = true;
			return !moved;
		});
		return {
			kind: "gap",
			reason: "no comparable conditions with matching planner digest",
			...(invalidated
				? {
						state: {
							...previous.data,
							pending,
							fingerprints,
							resolvedAtByCondition,
							windowStart: input.windowStart,
						},
					}
				: {}),
		};
	}
	const pendingDue = previous.data.predictions.filter(
		(p) =>
			p.status === "pending" && Date.parse(p.dueAt) <= Date.parse(input.now),
	);
	const unresolvedDue = changed
		? previous.data.predictions.filter((p) => p.status === "unresolved")
		: [];
	const selectedPredictions =
		unresolvedDue.length && pendingDue.length >= 4
			? [...pendingDue.slice(0, 3), ...unresolvedDue.slice(0, 1)]
			: [...pendingDue, ...unresolvedDue].slice(0, 4);
	const predictionPacket = selectedPredictions.map(
		({ baseline, ...prediction }) => {
			const members = baseline && patternMembers[baseline.patternId];
			const comparable =
				!!members &&
				!!baseline?.cohortHash &&
				!!baseline.coverageHash &&
				baseline.coverageHash === patternCoverage[baseline.patternId] &&
				baseline.cohortCount === members.length &&
				hash([...members].sort()) === baseline.cohortHash &&
				patterns.some((p) => p.id === baseline.patternId);
			if (!baseline) return { ...prediction, comparable };
			const {
				cohortHash: _hash,
				cohortCount: _count,
				coverageHash: _coverage,
				...publicBaseline
			} = baseline;
			return { ...prediction, baseline: publicBaseline, comparable };
		},
	);
	return {
		kind: "review",
		packet: {
			observationId: input.observationId,
			plannerDigest: input.plannerDigest,
			excluded: {
				missingIdentity: rows.filter((r) => !r.version || !r.config).length,
				mismatchedDigest: rows.filter(
					(r) =>
						!!r.version &&
						!!r.config &&
						r.plannerDigest !== input.plannerDigest,
				).length,
			},
			patterns,
			incumbent: incumbentEvidence(assessedPending),
			predictions: predictionPacket,
			now: input.now,
		},
		state: {
			...previous.data,
			pending: assessedPending,
			fingerprints,
			resolvedAtByCondition,
			windowStart: input.windowStart,
			patternMembers,
		},
		patternCoverage,
		rows,
	};
}

export function buildMakerReviewMessage(
	review: MakerReview,
	sources: Record<string, string>,
): string {
	const required = [
		"quant-mm-research-canon",
		"quant-proof-checklist",
		"poly-strategy-index",
		"market-making-roadmap",
		"poly-capital-allocation",
		"planner-source",
		"matching-work",
	];
	if (
		required.some((id) => !sources[id]?.trim()) ||
		Object.values(sources).some((s) => s.length > 12000)
	)
		throw new Error("missing or oversized review source");
	return [
		MAKER_REVIEW_MESSAGE_INSTRUCTION,
		"\n",
		JSON.stringify({ packet: review.packet, sources }),
		MAKER_REVIEW_OUTPUT_INSTRUCTION,
	].join("");
}
export function finishMakerReview(
	review: MakerReview,
	content: string,
): {
	state: MakerReviewState;
	verdict: "no_change" | "gap" | "proposal";
	report: z.infer<typeof reportSchema>;
} {
	const report = reportSchema.parse(JSON.parse(content));
	const allowed = new Set([
		...review.packet.patterns.map((p) => p.id),
		"quant-mm-research-canon",
		"quant-proof-checklist",
		"poly-strategy-index",
		"market-making-roadmap",
		"poly-capital-allocation",
		"planner-source",
		"matching-work",
	]);
	if (
		report.evidenceIds.some((id) => !allowed.has(id)) ||
		(report.verdict === "proposal" &&
			!report.evidenceIds.some((id) =>
				review.packet.patterns.some((p) => p.id === id),
			))
	)
		throw new Error("ungrounded review evidence");
	if (report.verdict === "proposal") {
		if (
			!report.alternative ||
			!report.estimatedRecovery ||
			!report.effort ||
			!report.blockers ||
			!report.falsifier ||
			!report.nextMeasurement
		)
			throw new Error("proposal requires investigation details");
		const primary = review.packet.patterns.find(
			(p) =>
				p.id === report.ranking?.primaryPatternId &&
				report.evidenceIds.includes(p.id),
		);
		if (
			!report.ranking ||
			!primary ||
			decimalParts(primary.netUsdc).units >= 0n ||
			primary.count <= 1 ||
			primary.counterexamples <= 0
		)
			throw new Error(
				"proposal requires an eligible cited primary pattern and ranking",
			);
		if (
			report.ranking.recoverableUsdc !== null &&
			compareExact(decimalParts(report.ranking.recoverableUsdc), {
				...decimalParts(primary.netUsdc),
				units: -decimalParts(primary.netUsdc).units,
			}) > 0
		)
			throw new Error("recovery exceeds observed loss");
		if (
			report.prediction?.patternId &&
			report.prediction.patternId !== primary.id
		)
			throw new Error("proposal prediction must use primary pattern");
		if (
			/\b(caused|proves|proven|guarantees|certainly caused)\b/i.test(
				report.claim,
			)
		)
			throw new Error("unsupported causal certainty");
		const required = [
			"quant-mm-research-canon",
			"quant-proof-checklist",
			"poly-strategy-index",
			"market-making-roadmap",
			"poly-capital-allocation",
			"planner-source",
			"matching-work",
		];
		if (
			required.some((id) => !report.evidenceIds.includes(id)) ||
			!review.packet.patterns.some(
				(p) =>
					report.evidenceIds.includes(p.id) &&
					decimalParts(p.netUsdc).units < 0n &&
					p.count > 1 &&
					p.counterexamples > 0,
			)
		)
			throw new Error("proposal lacks loss, control, or governing evidence");
	}
	if (report.prediction && report.prediction.status !== "pending")
		throw new Error("model cannot grade predictions");
	if (
		report.prediction &&
		Date.parse(report.prediction.dueAt) <= Date.parse(review.packet.now)
	)
		throw new Error("prediction must be due in the future");
	const due = review.packet.predictions;
	if (
		report.predictionChecks.length !== due.length ||
		due.some(
			(p) =>
				report.predictionChecks.filter((c) => c.test === p.test).length !== 1,
		) ||
		report.predictionChecks.some((c) =>
			c.evidenceIds.some((id) => !allowed.has(id)),
		)
	)
		throw new Error("invalid prediction checks");
	for (const check of report.predictionChecks) {
		const prediction = due.find((p) => p.test === check.test);
		if (
			check.status !== "unresolved" &&
			(!prediction?.comparable ||
				!prediction.baseline ||
				!review.packet.patterns.some(
					(p) =>
						p.id === prediction.baseline?.patternId &&
						check.evidenceIds.includes(p.id),
				))
		)
			throw new Error(
				"prediction assessment lacks comparable baseline evidence",
			);
	}
	const sameCause = (value: unknown) =>
		typeof value === "object" &&
		value !== null &&
		"causeClass" in value &&
		value.causeClass === report.causeClass;
	const existing = review.state.pending.some(sameCause);
	const normalizeTest = (test: string) =>
		test.trim().toLocaleLowerCase("en-US");
	// A prediction belongs to the finding that created it, even after that
	// finding is revised. Only a checked, comparable refutation can retire it.
	const refuted = due.filter((p) =>
		report.predictionChecks.some(
			(c) => c.test === p.test && c.status === "refuted",
		),
	);
	const associatedTests = (value: unknown): string[] => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return [];
		const entry = value as Record<string, unknown>;
		return refuted
			.filter((p) => {
				if (p.baseline?.causeClass)
					return p.baseline.causeClass === entry.causeClass;
				const matches = review.state.pending.filter((v) => {
					if (!v || typeof v !== "object" || Array.isArray(v)) return false;
					const candidate = v as Record<string, unknown>;
					const original = predictionSchema.safeParse(candidate.prediction);
					return (
						original.success &&
						original.data.test === p.test &&
						candidate.observationId === p.baseline?.observationId
					);
				});
				return matches.length === 1 && matches[0] === value;
			})
			.map((p) => p.test);
	};
	const dispositions: Array<{
		causeClass: string;
		disposition: "keep" | "revise" | "abandon";
		predictionTests: string[];
	}> = [];
	const pendingUnsorted = review.state.pending.flatMap((value) => {
		if (!value || typeof value !== "object" || Array.isArray(value))
			return [value];
		const entry = value as Record<string, unknown>;
		if (typeof entry.causeClass !== "string") return [value];
		const matched = associatedTests(value);
		const ids = Array.isArray(entry.evidenceIds) ? entry.evidenceIds : [];
		const oldPatterns = Array.isArray(entry.patterns) ? entry.patterns : [];
		const qualifying = oldPatterns.filter(
			(p) =>
				p &&
				typeof p === "object" &&
				ids.includes(p.id) &&
				typeof p.netUsdc === "string" &&
				decimalPattern.test(p.netUsdc) &&
				decimalParts(p.netUsdc).units < 0n &&
				p.count > 1 &&
				p.counterexamples > 0,
		);
		const valuations = Array.isArray(entry.valuations) ? entry.valuations : [];
		const corrected =
			entry.scorable === true &&
			qualifying.length > 0 &&
			valuations.every(
				(v) =>
					v &&
					typeof v.netUsdc === "string" &&
					(decimalParts(v.netUsdc).units >= 0n ||
						v.count <= 1 ||
						v.counterexamples <= 0),
			);
		const lineageChanged = entry.lineageChanged === true;
		const replaced = report.verdict === "proposal" && sameCause(value);
		const disposition = replaced
			? "revise"
			: matched.length || corrected || lineageChanged
				? "abandon"
				: "keep";
		dispositions.push({
			causeClass: entry.causeClass,
			disposition,
			predictionTests: matched,
		});
		if (disposition === "abandon") return [];
		return [entry];
	});
	const queueFull =
		report.verdict === "proposal" && !existing && pendingUnsorted.length >= 32;
	if (
		report.verdict === "proposal" &&
		(existing || pendingUnsorted.length < 32)
	) {
		const replacement = assessFinding(
			{
				...report,
				support: Object.fromEntries(
					[report.ranking?.primaryPatternId]
						.filter((id): id is string => !!id)
						.filter((id) => review.state.patternMembers?.[id])
						.map((id) => [id, review.state.patternMembers?.[id]]),
				),
				supportCoverage: Object.fromEntries(
					[report.ranking?.primaryPatternId]
						.filter((id): id is string => !!id)
						.filter((id) => review.patternCoverage[id])
						.map((id) => [id, review.patternCoverage[id]]),
				),
				observationId: review.packet.observationId,
				patterns: review.packet.patterns,
			},
			review.rows,
			review.packet.plannerDigest,
		);
		const index = pendingUnsorted.findIndex(sameCause);
		if (index < 0) pendingUnsorted.push(replacement);
		else {
			pendingUnsorted[index] = replacement;
			for (let i = pendingUnsorted.length - 1; i > index; i--) {
				if (sameCause(pendingUnsorted[i])) pendingUnsorted.splice(i, 1);
			}
		}
	}
	const pending = [...pendingUnsorted].sort((a, b) => {
		const priority = (value: unknown) => {
			if (
				typeof value !== "object" ||
				!value ||
				!("scorable" in value) ||
				value.scorable !== true ||
				!("valuations" in value) ||
				!Array.isArray(value.valuations) ||
				!("patterns" in value) ||
				!("evidenceIds" in value) ||
				!Array.isArray(value.patterns) ||
				!Array.isArray(value.evidenceIds)
			)
				return null;
			const ranking =
				"ranking" in value ? rankingSchema.safeParse(value.ranking) : null;
			if (!ranking?.success) return null;
			const pattern = value.valuations.find(
				(p: unknown) =>
					typeof p === "object" &&
					p !== null &&
					"id" in p &&
					p.id === ranking.data.primaryPatternId,
			);
			if (
				!pattern ||
				typeof pattern.netUsdc !== "string" ||
				!decimalPattern.test(pattern.netUsdc)
			)
				return null;
			const { effort, blockers, confidence, recoverableUsdc } = ranking.data;
			const strength =
				Math.min(10, Math.max(1, pattern.count)) *
				(pattern.counterexamples > 0 ? 2 : 1);
			const factor =
				strength *
				{ low: 1, medium: 2, high: 3 }[confidence] *
				{ low: 4, medium: 3, high: 2, unknown: 1 }[effort] *
				{ none: 4, present: 2, unknown: 1 }[blockers];
			const loss = decimalParts(pattern.netUsdc);
			const cap = { ...loss, units: loss.units < 0n ? -loss.units : 0n };
			const estimate =
				recoverableUsdc === null
					? { units: 0n, scale: 0 }
					: decimalParts(recoverableUsdc);
			const bounded = compareExact(estimate, cap) > 0 ? cap : estimate;
			return {
				score: { ...bounded, units: bounded.units * BigInt(factor) },
				factor,
				loss,
			};
		};
		const x = priority(a),
			y = priority(b);
		return x && y
			? compareExact(y.score, x.score) ||
					y.factor - x.factor ||
					compareExact(x.loss, y.loss)
			: x
				? -1
				: y
					? 1
					: 0;
	});
	const checked = review.state.predictions.map((p) => {
		const check = due.some((d) => d.test === p.test)
			? report.predictionChecks.find((c) => c.test === p.test)
			: undefined;
		return check ? { ...p, status: check.status } : p;
	});
	const newTest = report.prediction
		? normalizeTest(report.prediction.test)
		: null;
	const duplicate =
		newTest !== null && checked.some((p) => normalizeTest(p.test) === newTest);
	const predictions = [
		...checked.filter((p) => !due.some((d) => d.test === p.test)),
		...checked.filter((p) => due.some((d) => d.test === p.test)),
	];
	const predictionPattern =
		report.verdict === "proposal"
			? report.ranking?.primaryPatternId
			: report.prediction?.patternId;
	const citedPattern = review.packet.patterns.find(
		(p) => p.id === predictionPattern && report.evidenceIds.includes(p.id),
	);
	const newPrediction =
		report.prediction && citedPattern
			? {
					...report.prediction,
					baseline: {
						observationId: review.packet.observationId,
						patternId: citedPattern.id,
						netUsdc: citedPattern.netUsdc,
						cohortHash: hash(
							[
								...(review.state.patternMembers?.[citedPattern.id] ?? []),
							].sort(),
						),
						cohortCount: review.state.patternMembers?.[citedPattern.id]?.length,
						coverageHash: review.patternCoverage[citedPattern.id],
						...(report.verdict === "proposal" && !queueFull
							? { causeClass: report.causeClass }
							: {}),
					},
				}
			: undefined;
	if (report.prediction && !newPrediction)
		throw new Error("prediction requires cited baseline pattern");
	if (report.prediction && !duplicate) {
		if (predictions.length >= 32) {
			const assessed = predictions.findIndex(
				(p) => p.status === "supported" || p.status === "refuted",
			);
			if (assessed >= 0) predictions.splice(assessed, 1);
		}
		if (predictions.length < 32 && newPrediction)
			predictions.push(newPrediction);
	}
	const predictionQueueFull =
		!!report.prediction &&
		!duplicate &&
		!predictions.some((p) => p === newPrediction);
	return {
		state: {
			...review.state,
			pending,
			predictions,
			lastReview: {
				observationId: review.packet.observationId,
				patterns: review.packet.patterns,
				report,
				dispositions,
			},
			queueFull,
			predictionQueueFull,
		},
		verdict: report.verdict,
		report,
	};
}
