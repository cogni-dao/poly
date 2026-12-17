// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { createHash } from "node:crypto";
import { z } from "zod";
import { MAKER_REVIEW_MESSAGE_INSTRUCTION } from "./prompts";

const rowSchema = z
	.object({
		conditionId: z.string().min(1),
		version: z.string().nullable(),
		config: z.string().nullable(),
		plannerDigest: z.string().nullable(),
		fills: z.number().int().nonnegative(),
		netUsdc: z.number().finite(),
		buyCostUsdc: z.number().finite().nonnegative(),
		feesUsdc: z.number().finite(),
		pairedNetUsdc: z.number().finite().nullable(),
		residualNetUsdc: z.number().finite().nullable(),
		oneSided: z.boolean(),
	})
	.strict();
const predictionSchema = z
	.object({
		test: z.string().min(1).max(500),
		dueAt: z.string().datetime(),
		status: z.enum(["pending", "supported", "refuted", "unresolved"]),
	})
	.strict();
const stateSchema = z
	.object({
		version: z.literal(2),
		fingerprints: z.record(z.string()),
		pending: z.array(z.unknown()).max(32),
		predictions: z.array(predictionSchema).max(32),
		lastReview: z.unknown().optional(),
		queueFull: z.boolean().optional(),
		predictionQueueFull: z.boolean().optional(),
	})
	.strict();
const hash = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Row = z.infer<typeof rowSchema>;
const reportSchema = z
	.object({
		schemaVersion: z.literal(2),
		verdict: z.enum(["no_change", "gap", "proposal"]),
		evidenceIds: z.array(z.string()).min(1).max(16),
		causeClass: z.string().regex(/^[a-z0-9-]{1,64}$/),
		claim: z.string().min(1).max(1200),
		alternative: z.string().min(1).max(1000),
		estimatedRecovery: z.string().min(1).max(500),
		effort: z.string().min(1).max(500),
		blockers: z.string().min(1).max(500),
		falsifier: z.string().min(1).max(500),
		nextMeasurement: z.string().min(1).max(500),
		prediction: predictionSchema.optional(),
		predictionChecks: z
			.array(
				z
					.object({
						test: z.string(),
						status: z.enum(["supported", "refuted", "unresolved"]),
						evidenceIds: z.array(z.string()).min(1),
					})
					.strict(),
			)
			.max(32)
			.default([]),
	})
	.strict();
type State = z.infer<typeof stateSchema>;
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
			netUsdc: number;
			buyCostUsdc: number;
			feesUsdc: number;
			wins: number;
			counterexamples: number;
			oneSided: number;
			pairedNetUsdc: number | null;
			residualNetUsdc: number | null;
		}>;
		predictions: State["predictions"];
		now: string;
	};
	state: State;
};

export function prepareMakerReview(input: {
	rows: Row[];
	previous: unknown;
	now: string;
	plannerDigest: string;
	observationId: string;
}): MakerReview | { kind: "skip" | "gap"; reason: string } {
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
		!input.plannerDigest ||
		!input.observationId
	)
		return { kind: "gap", reason: "invalid evidence or prior state" };
	const rows = parsed.data;
	if (new Set(rows.map((r) => r.conditionId)).size !== rows.length)
		return { kind: "gap", reason: "duplicate conditions" };
	const fingerprints = Object.fromEntries(
		rows.map((r) => [hash(r.conditionId), hash(r)]),
	);
	// Expiry alone is not a new observation. Compare only currently present conditions.
	const changed = Object.entries(fingerprints).some(
		([id, value]) => previous.data.fingerprints[id] !== value,
	);
	const due = previous.data.predictions.some(
		(p) =>
			p.status === "pending" && Date.parse(p.dueAt) <= Date.parse(input.now),
	);
	if (!changed && !due)
		return { kind: "skip", reason: "no changed conditions or due predictions" };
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
	const patterns = [...groups.entries()]
		.map(([key, group]) => {
			const [version, config, plannerDigest, dimension] = JSON.parse(key) as [
				string,
				string,
				string,
				string,
			];
			const sum = (f: (r: Row) => number) =>
				group.reduce((a, r) => a + f(r), 0);
			return {
				id: `pattern-${hash(key).slice(0, 16)}`,
				dimension,
				version,
				config,
				plannerDigest,
				count: group.length,
				fills: sum((r) => r.fills),
				netUsdc: sum((r) => r.netUsdc),
				buyCostUsdc: sum((r) => r.buyCostUsdc),
				feesUsdc: sum((r) => r.feesUsdc),
				wins: group.filter((r) => r.netUsdc > 0).length,
				counterexamples: group.filter((r) => r.netUsdc >= 0).length,
				oneSided: group.filter((r) => r.oneSided).length,
				pairedNetUsdc: group.every((r) => r.pairedNetUsdc !== null)
					? sum((r) => r.pairedNetUsdc ?? 0)
					: null,
				residualNetUsdc: group.every((r) => r.residualNetUsdc !== null)
					? sum((r) => r.residualNetUsdc ?? 0)
					: null,
			};
		})
		.sort(
			(a, b) =>
				a.netUsdc - b.netUsdc || b.count - a.count || a.id.localeCompare(b.id),
		)
		.slice(0, 3);
	if (!patterns.length)
		return {
			kind: "gap",
			reason: "no comparable conditions with matching planner digest",
		};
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
			predictions: previous.data.predictions,
			now: input.now,
		},
		state: { ...previous.data, fingerprints },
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
	return `${MAKER_REVIEW_MESSAGE_INSTRUCTION}\n${JSON.stringify({ packet: review.packet, sources })}`;
}
export function finishMakerReview(
	review: MakerReview,
	content: string,
): {
	state: unknown;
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
		const required = [
			"quant-mm-research-canon",
			"quant-proof-checklist",
			"poly-strategy-index",
			"market-making-roadmap",
			"poly-capital-allocation",
			"planner-source",
		];
		if (
			required.some((id) => !report.evidenceIds.includes(id)) ||
			!review.packet.patterns.some(
				(p) =>
					report.evidenceIds.includes(p.id) &&
					p.netUsdc < 0 &&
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
	const due = review.state.predictions.filter(
		(p) =>
			p.status === "pending" &&
			Date.parse(p.dueAt) <= Date.parse(review.packet.now),
	);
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
	const existing = review.state.pending.some(
		(value) =>
			typeof value === "object" &&
			value !== null &&
			"causeClass" in value &&
			value.causeClass === report.causeClass,
	);
	const pending =
		report.verdict === "proposal" &&
		!existing &&
		review.state.pending.length < 32
			? [
					...review.state.pending,
					{
						...report,
						observationId: review.packet.observationId,
						patterns: review.packet.patterns,
					},
				]
			: review.state.pending;
	const checked = review.state.predictions.map((p) => {
		const check = due.includes(p)
			? report.predictionChecks.find((c) => c.test === p.test)
			: undefined;
		return check ? { ...p, status: check.status } : p;
	});
	const normalizeTest = (test: string) =>
		test.trim().toLocaleLowerCase("en-US");
	const newTest = report.prediction ? normalizeTest(report.prediction.test) : null;
	const duplicate = newTest !== null && checked.some((p) => normalizeTest(p.test) === newTest);
	const predictions = [...checked];
	if (report.prediction && !duplicate) {
		if (predictions.length >= 32) {
			const assessed = predictions.findIndex((p) => p.status !== "pending");
			if (assessed >= 0) predictions.splice(assessed, 1);
		}
		if (predictions.length < 32) predictions.push(report.prediction);
	}
	const predictionQueueFull =
		!!report.prediction &&
		!duplicate &&
		!predictions.some((p) => p === report.prediction);
	const queueFull =
		report.verdict === "proposal" &&
		!existing &&
		review.state.pending.length >= 32;
	return {
		state: {
			...review.state,
			pending,
			predictions,
			lastReview: {
				observationId: review.packet.observationId,
				patterns: review.packet.patterns,
				report,
			},
			queueFull,
			predictionQueueFull,
		},
		verdict: report.verdict,
		report,
	};
}
