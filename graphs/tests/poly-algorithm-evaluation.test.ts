// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";

import {
	createPolyAlgorithmEvaluationGraph,
	POLY_ALGORITHM_EVALUATION_GRAPH_NAME,
	POLY_ALGORITHM_EVALUATION_SCHEMA_VERSION,
	POLY_ALGORITHM_EVALUATION_TOOL_IDS,
	PolyAlgorithmEvaluationReportSchema,
} from "../src";
import { POLY_ALGORITHM_EVALUATION_EDO_DOMAIN } from "../src/graphs/poly-algorithm-evaluation/prompts";

const validGapReport = {
	schemaVersion: POLY_ALGORITHM_EVALUATION_SCHEMA_VERSION,
	verdict: "gap" as const,
	algorithm: {
		algorithmId: null,
		algorithmVersionId: null,
		configHash: null,
	},
	evidence: [
		{
			id: "algorithm-contract",
			source: "knowledge" as const,
			factPath: "poly-algorithm-contract.required-input-envelope",
			observedAt: null,
			note: "Immutable identity is required before evaluating an algorithm.",
		},
		{
			id: "planner-source",
			source: "repository" as const,
			factPath:
				"repo:main:app/src/features/copy-trade/plan-mirror.ts#L1-L40@abc1234",
			observedAt: null,
			note: "SHA-stamped planner source is available for comparison.",
		},
	],
	gaps: [
		{
			code: "account_read_unavailable" as const,
			requiredFact: "explicit billing-account evidence",
			reason: "No unambiguous explicit-input account tool is bound in v1.",
		},
		{
			code: "algorithm_identity_missing" as const,
			requiredFact: "algorithm_version_id and config_hash",
			reason:
				"Available knowledge does not expose a current immutable identity.",
		},
	],
	findings: [
		{
			rank: 1,
			claim: "Current evidence cannot attribute performance to one version.",
			confidencePct: 100,
			evidenceIds: ["algorithm-contract", "planner-source"],
		},
	],
	nextExperiment: {
		title: "Capture immutable identity with the next decision",
		hypothesis:
			"A complete decision lineage will make one version independently evaluable.",
		metric: "decisions with complete immutable identity",
		expectedDirection: "increase to 100%",
		evaluateAt: "2026-10-16T20:00:00.000Z",
		riskBound:
			"paper account only; zero trade or policy writes from this graph",
		stopCondition: "stop if any required identity field is missing",
		ethicalRationale:
			"Improves explainable paper evidence without manipulating markets or risking funds.",
		hypothesisId: "algorithm-lineage-complete",
	},
	persistence: {
		status: "committed" as const,
		tool: "core__edo_hypothesize" as const,
		domain: POLY_ALGORITHM_EVALUATION_EDO_DOMAIN,
		hypothesisId: "algorithm-lineage-complete",
		committed: true as const,
	},
	summary: "Identity is a GAP; the next paper experiment measures lineage.",
};

describe("poly-algorithm-evaluation output v1", () => {
	it("accepts a legacy missing-packet gap without claiming a write", () => {
		const report = {
			...validGapReport,
			evidence: [
				{
					id: "missing-packet",
					source: "account_read",
					factPath: "input.trusted_packet",
					observedAt: null,
					note: "No trusted maker packet supplied.",
				},
			],
			gaps: [
				{
					code: "repository_unavailable",
					requiredFact: "planner source",
					reason: "No trusted packet supplied",
				},
				{
					code: "persistence_failed",
					requiredFact: "durable finding",
					reason: "No write was attempted",
				},
			],
			findings: [
				{
					rank: 1,
					claim: "Evidence is unavailable",
					confidencePct: 100,
					evidenceIds: ["missing-packet"],
				},
			],
			persistence: {
				status: "failed",
				domain: "strategy",
				hypothesisId: validGapReport.nextExperiment.hypothesisId,
				committed: false,
				reason: "No write was attempted",
			},
		};
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse(report),
		).not.toThrow();
	});

	it("accepts an evidence-grounded GAP with one persisted next experiment", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse(validGapReport),
		).not.toThrow();
	});

	it("uses account_read_unavailable as the canonical account GAP code", () => {
		expect(validGapReport.gaps[0]?.code).toBe("account_read_unavailable");
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				gaps: [
					{
						...validGapReport.gaps[0],
						code: "account_unavailable",
					},
				],
			}),
		).toThrow();
	});

	it("rejects findings that cite evidence absent from the report", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				findings: [
					{ ...validGapReport.findings[0], evidenceIds: ["invented"] },
				],
			}),
		).toThrow(/unknown evidence/i);
	});

	it("rejects a report with no evidence", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				evidence: [],
			}),
		).toThrow();
	});

	it("requires SHA-stamped repository evidence", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				evidence: validGapReport.evidence.filter(
					(item) => item.source !== "repository",
				),
			}),
		).toThrow(/repository evidence/i);
	});

	it("rejects an invented repository citation shape", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				evidence: validGapReport.evidence.map((item) =>
					item.source === "repository"
						? { ...item, factPath: "app/src/fake.ts" }
						: item,
				),
			}),
		).toThrow(/sha-stamped citation/i);
	});

	it("requires a ranked finding to cite repository evidence", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				findings: [
					{
						...validGapReport.findings[0],
						evidenceIds: ["algorithm-contract"],
					},
				],
			}),
		).toThrow(/finding must cite repository/i);
	});

	it("accepts a typed evidence conflict GAP", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				gaps: [
					...validGapReport.gaps,
					{
						code: "evidence_conflict",
						requiredFact: "Position-gap reduction behavior",
						reason:
							"Merged guidance says buy-only while a ranking claims excess is sold.",
					},
				],
			}),
		).not.toThrow();
	});

	it("requires an ethical mission rationale for the next experiment", () => {
		const { ethicalRationale: _omitted, ...nextExperiment } =
			validGapReport.nextExperiment;
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				nextExperiment,
			}),
		).toThrow();
	});

	it("rejects EDO persistence outside the strategy domain", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				persistence: {
					...validGapReport.persistence,
					domain: "poly",
				},
			}),
		).toThrow();
	});

	it("rejects unstable hypothesis ids", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				nextExperiment: {
					...validGapReport.nextExperiment,
					hypothesisId: "algorithm:lineage:complete",
				},
				persistence: {
					...validGapReport.persistence,
					hypothesisId: "algorithm:lineage:complete",
				},
			}),
		).toThrow();
	});

	it("rejects a report with no ranked findings", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				findings: [],
			}),
		).toThrow();
	});

	it("rejects experiment-ready claims with missing immutable identity", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				verdict: "experiment_ready",
				gaps: [],
			}),
		).toThrow(/complete algorithm identity/i);
	});

	it("rejects a next experiment that does not reference its durable hypothesis", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				nextExperiment: {
					...validGapReport.nextExperiment,
					hypothesisId: "invented-hypothesis",
				},
			}),
		).toThrow(/must reference/i);
	});

	it("accepts repeat-run reuse without a duplicate write", () => {
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				persistence: {
					status: "reused",
					domain: POLY_ALGORITHM_EVALUATION_EDO_DOMAIN,
					hypothesisId: "algorithm-lineage-complete",
					committed: false,
				},
			}),
		).not.toThrow();
	});

	it("requires a typed GAP when persistence fails", () => {
		const failedPersistence = {
			status: "failed" as const,
			domain: POLY_ALGORITHM_EVALUATION_EDO_DOMAIN,
			hypothesisId: "algorithm-lineage-complete",
			committed: false as const,
			reason: "safe tool failure",
		};

		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				persistence: failedPersistence,
			}),
		).toThrow(/typed gap/i);
		expect(() =>
			PolyAlgorithmEvaluationReportSchema.parse({
				...validGapReport,
				gaps: [
					...validGapReport.gaps,
					{
						code: "persistence_failed",
						requiredFact: "durable EDO hypothesis",
						reason: "safe tool failure",
					},
				],
				persistence: failedPersistence,
			}),
		).not.toThrow();
	});
});

describe("poly-algorithm-evaluation graph boundary", () => {
	it("exports a stable graph name for the node catalog to bind", () => {
		// The runtime catalog is app-local and injected (poly-graph-catalog-binding);
		// this package only owns the factory, the name and the tool set.
		expect(POLY_ALGORITHM_EVALUATION_GRAPH_NAME).toBe(
			"poly-algorithm-evaluation",
		);
		expect(createPolyAlgorithmEvaluationGraph).toBeTypeOf("function");
	});

	it("offers no model tools", () => {
		expect(POLY_ALGORITHM_EVALUATION_TOOL_IDS).toEqual([]);
	});

	it("compiles a runnable with a fixed structured-output contract", () => {
		const fakeLlm = {
			invoke: async () => ({ content: "" }),
			withStructuredOutput: () => ({ invoke: async () => ({}) }),
		} as unknown as Parameters<
			typeof createPolyAlgorithmEvaluationGraph
		>[0]["llm"];
		expect(() =>
			createPolyAlgorithmEvaluationGraph({
				llm: fakeLlm,
				tools: [],
			}),
		).toThrow("cogni_requires_base_language_model");
	});
});

describe("maker review v2", () => {
	const rank = (primaryPatternId: string | undefined) => ({
		primaryPatternId,
		effort: "low",
		blockers: "none",
		recoverableUsdc: null,
		confidence: "medium",
	});
	const row = {
		conditionId: "synthetic-a",
		resolvedAt: "2025-12-30T00:00:00.000000Z",
		version: "v1",
		config: "config",
		plannerDigest: "digest",
		fills: 3,
		netUsdc: "-5",
		buyCostUsdc: "10",
		feesUsdc: "1",
		pairedNetUsdc: "-3",
		residualNetUsdc: "-2",
		oneSided: false,
	};
	const input = {
		rows: [
			row,
			{
				...row,
				conditionId: "synthetic-b",
				netUsdc: "1",
				resolvedAt: "2025-12-29T00:00:00.000000Z",
			},
		],
		previous: null,
		now: "2026-01-01T00:00:00.000Z",
		windowStart: "2025-12-28T00:00:00.000000Z",
		plannerDigest: "digest",
		observationId: "synthetic-observation",
	};
	it("accepts grounded non-proposals without inventing an investigation", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview(input);
		if (review.kind !== "review") throw Error("expected review");
		const evidenceId = review.packet.patterns[0]?.id;
		const report = {
			schemaVersion: 2,
			verdict: "no_change",
			evidenceIds: [evidenceId],
			causeClass: "unchanged-ranking",
			claim: "The existing priority remains supported by the observed loss.",
			predictionChecks: [],
		};
		for (const verdict of ["no_change", "gap"]) {
			const result = finishMakerReview(
				review,
				JSON.stringify({ ...report, verdict }),
			);
			expect(result.verdict).toBe(verdict);
			expect(result.state.pending).toHaveLength(0);
		}
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({ ...report, evidenceIds: ["invented"] }),
			),
		).toThrow();
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({
					...report,
					verdict: "proposal",
					ranking: rank(evidenceId),
					evidenceIds: [
						evidenceId,
						"quant-mm-research-canon",
						"quant-proof-checklist",
						"poly-strategy-index",
						"market-making-roadmap",
						"poly-capital-allocation",
						"planner-source",
						"matching-work",
					],
				}),
			),
		).toThrow(/proposal requires investigation details/);
	});
	it("accepts a measured proposal and fails closed on lost units or invalid replies", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview(input);
		if (review.kind !== "review") throw Error("expected review");
		const id = review.packet.patterns[0]?.id;
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			causeClass: "inventory-loss",
			claim:
				"Two markets net -4 USDC; one won. Inventory may explain the loss.",
			alternative: "Variance may explain the outcome.",
			estimatedRecovery: "Unknown.",
			effort: "Offline comparison.",
			blockers: "Small sample.",
			falsifier: "No difference in a larger sample.",
			nextMeasurement:
				"Compare net USDC per fill offline across a larger sample.",
			predictionChecks: [],
			evidenceIds: [
				id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			ranking: {
				...rank(id),
				effort: "medium",
				blockers: "present",
				confidence: "low",
			},
		};
		const saved = finishMakerReview(review, JSON.stringify(report));
		expect(saved.verdict).toBe("proposal");
		expect(saved.state.pending).toHaveLength(1);
		expect(prepareMakerReview({ ...input, previous: saved.state }).kind).toBe(
			"skip",
		);
		expect(
			prepareMakerReview({ ...input, previous: saved.state, rows: [row] }),
		).toMatchObject({
			kind: "gap",
			reason: "settlement disappeared before expiry",
		});
		for (const reply of [
			"not JSON",
			JSON.stringify({ ...report, claim: {} }),
			JSON.stringify({ ...report, evidenceIds: ["invented"] }),
		]) {
			expect(() => finishMakerReview(review, reply)).toThrow();
		}
	});
	it("detects corrections but skips unchanged input and expiry", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview(input);
		expect(review.kind).toBe("review");
		if (review.kind !== "review") return;
		const result = finishMakerReview(
			review,
			JSON.stringify({
				schemaVersion: 2,
				verdict: "gap",
				evidenceIds: [review.packet.patterns[0]?.id],
				causeClass: "unknown",
				claim: "unknown",
				alternative: "unknown",
				estimatedRecovery: "unknown",
				effort: "unknown",
				blockers: "unknown",
				falsifier: "unknown",
				nextMeasurement: "unknown",
			}),
		);
		expect(prepareMakerReview({ ...input, previous: result.state }).kind).toBe(
			"skip",
		);
		expect(
			prepareMakerReview({
				...input,
				rows: [row],
				previous: result.state,
			}).kind,
		).toBe("gap");
		expect(
			prepareMakerReview({
				...input,
				rows: [{ ...row, feesUsdc: "2" }, input.rows[1]],
				previous: result.state,
			}).kind,
		).toBe("review");
	});
	it("suppresses only proven expiry at microsecond precision and checkpoints reappearance", async () => {
		const { prepareMakerReview } = await import("../src");
		const first = prepareMakerReview(input);
		if (first.kind !== "review") throw Error("expected review");
		const boundary = {
			...input,
			previous: first.state,
			rows: [row],
			windowStart: "2025-12-29T00:00:00.000000Z",
		};
		expect(prepareMakerReview(boundary)).toMatchObject({
			kind: "gap",
			reason: "settlement disappeared before expiry",
		});
		const expired = prepareMakerReview({
			...boundary,
			windowStart: "2025-12-29T00:00:00.000001Z",
		});
		expect(expired.kind).toBe("skip");
		if (expired.kind !== "skip" || !expired.state)
			throw Error("expected expiry checkpoint");
		const reappeared = prepareMakerReview({
			...input,
			previous: expired.state,
			windowStart: "2025-12-29T00:00:00.000001Z",
			rows: [
				row,
				{
					...row,
					conditionId: "synthetic-b",
					netUsdc: "1",
					resolvedAt: "2025-12-29T00:00:00.000002Z",
				},
			],
		});
		expect(reappeared.kind).toBe("review");
	});
	it("refreshes timestamp-only corrections and fails closed on legacy provenance", async () => {
		const { prepareMakerReview } = await import("../src");
		const first = prepareMakerReview(input);
		if (first.kind !== "review") throw Error("expected review");
		const revised = prepareMakerReview({
			...input,
			previous: first.state,
			rows: [
				row,
				{ ...input.rows[1], resolvedAt: "2025-12-29T00:00:00.000002Z" },
			],
		});
		if (revised.kind !== "skip" || !revised.state)
			throw Error("expected refreshed checkpoint");
		expect(
			prepareMakerReview({
				...input,
				previous: revised.state,
				rows: [row],
				windowStart: "2025-12-29T00:00:00.000001Z",
			}),
		).toMatchObject({
			kind: "gap",
			reason: "settlement disappeared before expiry",
		});
		const {
			resolvedAtByCondition: _old,
			windowStart: _start,
			...legacy
		} = first.state;
		expect(prepareMakerReview({ ...input, previous: legacy })).toMatchObject({
			kind: "gap",
			reason: "prior settlement provenance unavailable",
		});
	});

	it("rejects invented evidence and missing lineage", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		expect(prepareMakerReview({ ...input, plannerDigest: "other" }).kind).toBe(
			"gap",
		);
		const review = prepareMakerReview(input);
		if (review.kind !== "review") throw Error("expected review");
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({
					schemaVersion: 2,
					verdict: "gap",
					evidenceIds: ["invented"],
					causeClass: "unknown",
					claim: "unknown",
					alternative: "unknown",
					estimatedRecovery: "unknown",
					effort: "unknown",
					blockers: "unknown",
					falsifier: "unknown",
					nextMeasurement: "unknown",
				}),
			),
		).toThrow(/ungrounded/);
	});
	it("requires actual loss, controls and each governing source for proposals", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview(input);
		if (review.kind !== "review") throw Error("expected review");
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(review.packet.patterns[0]?.id),
			evidenceIds: [
				review.packet.patterns[0]?.id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			causeClass: "synthetic",
			claim: "possible loss",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "unknown",
			blockers: "sandbox unavailable",
			falsifier: "no repeated loss",
			nextMeasurement: "next settled market",
		};
		const done = finishMakerReview(review, JSON.stringify(report));
		expect(done.verdict).toBe("proposal");
		expect(done.state).toMatchObject({
			lastReview: { observationId: "synthetic-observation" },
			pending: [{ causeClass: "synthetic" }],
		});
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({
					...report,
					evidenceIds: [review.packet.patterns[0]?.id],
				}),
			),
		).toThrow(/governing evidence/);
	});
	it("rechecks and retires due predictions", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const first = prepareMakerReview(input);
		if (first.kind !== "review") throw Error("expected review");
		const report = {
			schemaVersion: 2,
			verdict: "gap",
			evidenceIds: [first.packet.patterns[0]?.id],
			causeClass: "unknown",
			claim: "unknown",
			alternative: "unknown",
			estimatedRecovery: "unknown",
			effort: "unknown",
			blockers: "unknown",
			falsifier: "unknown",
			nextMeasurement: "unknown",
			prediction: {
				test: "synthetic test",
				patternId: first.packet.patterns[0]?.id,
				dueAt: "2026-01-02T00:00:00.000Z",
				status: "pending",
			},
		};
		const saved = finishMakerReview(first, JSON.stringify(report));
		const due = prepareMakerReview({
			...input,
			previous: saved.state,
			now: "2026-01-02T00:00:00.000Z",
		});
		if (due.kind !== "review") throw Error("expected due review");
		expect(() =>
			finishMakerReview(
				due,
				JSON.stringify({ ...report, prediction: undefined }),
			),
		).toThrow(/prediction checks/);
		const checked = finishMakerReview(
			due,
			JSON.stringify({
				...report,
				prediction: undefined,
				predictionChecks: [
					{
						test: "synthetic test",
						status: "unresolved",
						evidenceIds: [due.packet.patterns[0]?.id],
					},
				],
			}),
		);
		const reconsider = prepareMakerReview({
			...input,
			previous: checked.state,
			rows: [{ ...row, netUsdc: "-6" }, input.rows[1]],
			observationId: "changed",
		});
		if (reconsider.kind !== "review") throw Error("expected reconsideration");
		expect(reconsider.packet.predictions.map((p) => p.test)).toEqual([
			"synthetic test",
		]);
		expect(
			prepareMakerReview({
				...input,
				previous: checked.state,
				now: "2026-01-03T00:00:00.000Z",
			}).kind,
		).toBe("skip");
	});
	it("keeps full pending queues and records capacity without blocking a review", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const previous = {
			version: 2,
			fingerprints: {},
			pending: Array.from({ length: 32 }, (_, i) => ({
				causeClass: `cause-${i}`,
			})),
			predictions: Array.from({ length: 32 }, (_, i) => ({
				test: `test-${i}`,
				dueAt: "2026-02-01T00:00:00.000Z",
				status: "pending",
			})),
		};
		const review = prepareMakerReview({ ...input, previous });
		if (review.kind !== "review") throw Error("expected review");
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(review.packet.patterns[0]?.id),
			evidenceIds: [
				review.packet.patterns[0]?.id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			causeClass: "new-cause",
			claim: "possible loss",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "unknown",
			blockers: "none",
			falsifier: "no loss",
			nextMeasurement: "next market",
			prediction: {
				test: "new-test",
				dueAt: "2026-02-01T00:00:00.000Z",
				status: "pending",
			},
		};
		const result = finishMakerReview(review, JSON.stringify(report));
		expect(result.state).toMatchObject({
			queueFull: true,
			predictionQueueFull: true,
			lastReview: {
				observationId: "synthetic-observation",
				patterns: review.packet.patterns,
			},
		});
		expect((result.state as typeof previous).pending).toHaveLength(32);
		expect((result.state as typeof previous).predictions).toHaveLength(32);
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({
					...report,
					prediction: { ...report.prediction, dueAt: input.now },
				}),
			),
		).toThrow(/future/);
	});
	it("retires an unpredicted finding only on comparable corrected evidence", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const first = prepareMakerReview(input);
		if (first.kind !== "review") throw Error("expected review");
		const id = first.packet.patterns[0]?.id;
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(id),
			causeClass: "original",
			evidenceIds: [
				id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			claim: "possible loss",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "low",
			blockers: "none",
			falsifier: "no loss",
			nextMeasurement: "next",
		};
		const initial = finishMakerReview(first, JSON.stringify(report));
		const reorder = (v: unknown): unknown =>
			Array.isArray(v)
				? v.map(reorder)
				: v && typeof v === "object"
					? Object.fromEntries(
							Object.entries(v)
								.reverse()
								.map(([k, value]) => [k, reorder(value)]),
						)
					: v;
		const persisted = reorder(JSON.parse(JSON.stringify(initial.state)));
		expect(prepareMakerReview({ ...input, previous: persisted }).kind).toBe(
			"skip",
		);
		const unrelated = { causeClass: "unrelated", evidenceIds: ["other"] };
		const noGroups = input.rows.map((r) => ({ ...r, version: null }));
		const missing = prepareMakerReview({
			...input,
			previous: {
				...initial.state,
				pending: [...initial.state.pending, unrelated],
			},
			rows: noGroups,
		});
		expect(missing.kind).toBe("gap");
		if (missing.kind !== "gap" || !missing.state)
			throw Error("expected persisted invalidation");
		expect(missing.state.pending).toMatchObject([unrelated]);
		expect(missing.state.predictions).toEqual(initial.state.predictions);
		expect(
			prepareMakerReview({ ...input, previous: missing.state, rows: noGroups })
				.kind,
		).toBe("gap");
		const expired = prepareMakerReview({
			...input,
			previous: initial.state,
			rows: [],
			windowStart: "2025-12-31T00:00:00.000000Z",
		});
		expect(expired.kind).toBe("skip");
		const extra = {
			...row,
			conditionId: "unrelated",
			config: "other",
			netUsdc: "-1",
		};
		const intermediate = prepareMakerReview({
			...input,
			previous: initial.state,
			rows: [...input.rows, extra],
			observationId: "intermediate",
		});
		if (intermediate.kind !== "review")
			throw Error("expected intermediate review");
		const kept = finishMakerReview(
			intermediate,
			JSON.stringify({
				schemaVersion: 2,
				verdict: "no_change",
				causeClass: "original",
				evidenceIds: [intermediate.packet.patterns[0]?.id],
				claim:
					"The original loss remains supported and the priority remains appropriate.",
				predictionChecks: [],
			}),
		);
		expect(kept.state.pending).toHaveLength(1);
		expect(kept.state.pending[0]).toMatchObject({ causeClass: "original" });
		expect(kept.state.predictions).toHaveLength(0);
		expect(kept.state.lastReview).toMatchObject({
			dispositions: [{ causeClass: "original", disposition: "keep" }],
		});
		for (const changedRow of [
			{ ...row, version: "v2" },
			{ ...row, config: null },
			{ ...row, plannerDigest: "other" },
		]) {
			const moved = prepareMakerReview({
				...input,
				previous: kept.state,
				rows: [changedRow, input.rows[1], extra],
				observationId: "lineage-correction",
			});
			if (moved.kind !== "review") throw Error("expected lineage review");
			expect(moved.packet.incumbent).toBeNull();
			expect(moved.state.pending[0]).toMatchObject({
				scorable: false,
				lineageChanged: true,
			});
			const assessment = {
				...report,
				verdict: "gap",
				causeClass: "unknown",
				evidenceIds: [moved.packet.patterns[0]?.id],
			};
			expect(
				finishMakerReview(moved, JSON.stringify(assessment)).state.pending,
			).toHaveLength(0);
		}
		const corrected = prepareMakerReview({
			...input,
			previous: initial.state,
			rows: [{ ...row, netUsdc: "6" }, input.rows[1]],
			observationId: "corrected",
		});
		if (corrected.kind !== "review") throw Error("expected review");
		const result = finishMakerReview(
			corrected,
			JSON.stringify({
				...report,
				verdict: "no_change",
				causeClass: "unknown",
			}),
		);
		expect(result.state.pending).toHaveLength(0);
		expect(result.state.lastReview).toMatchObject({
			dispositions: [{ causeClass: "original", disposition: "abandon" }],
		});
		const added = prepareMakerReview({
			...input,
			previous: initial.state,
			rows: [
				{ ...row, netUsdc: "6" },
				input.rows[1],
				{ ...row, conditionId: "new", netUsdc: "-10" },
			],
			observationId: "correction-and-addition",
		});
		if (added.kind !== "review") throw Error("expected review");
		expect(
			finishMakerReview(
				added,
				JSON.stringify({ ...report, verdict: "gap", causeClass: "unknown" }),
			).state.pending,
		).toHaveLength(0);
		const oldA = {
			...row,
			resolvedAt: "2025-12-29T00:00:00.000000Z",
			netUsdc: "-10",
		};
		const newB = {
			...input.rows[1],
			resolvedAt: "2025-12-30T00:00:00.000000Z",
		};
		const baseline = prepareMakerReview({ ...input, rows: [oldA, newB] });
		if (baseline.kind !== "review") throw Error("expected baseline");
		const saved = finishMakerReview(baseline, JSON.stringify(report));
		const extraAfterExpiry = {
			...row,
			conditionId: "new",
			config: "other",
			netUsdc: "-1",
		};
		const expiryWithAddition = prepareMakerReview({
			...input,
			previous: saved.state,
			rows: [newB, extraAfterExpiry],
			windowStart: "2025-12-30T00:00:00.000000Z",
			observationId: "expiry",
		});
		if (expiryWithAddition.kind !== "review") throw Error("expected review");
		const afterExpiry = finishMakerReview(
			expiryWithAddition,
			JSON.stringify({ ...report, verdict: "gap", causeClass: "unknown" }),
		);
		expect(afterExpiry.state.pending[0]).toMatchObject({
			scorable: false,
			observationId: input.observationId,
		});
		const afterCorrection = prepareMakerReview({
			...input,
			previous: afterExpiry.state,
			rows: [{ ...newB, netUsdc: "2" }, extraAfterExpiry],
			windowStart: "2025-12-30T00:00:00.000000Z",
			observationId: "correction",
		});
		if (afterCorrection.kind !== "review") throw Error("expected correction");
		const retained = finishMakerReview(
			afterCorrection,
			JSON.stringify({ ...report, verdict: "gap", causeClass: "unknown" }),
		);
		expect(retained.state.pending[0]).toMatchObject({
			scorable: false,
			observationId: input.observationId,
			patterns: (saved.state.pending[0] as { patterns: unknown }).patterns,
		});
	});
	it("refreshes a full same-cause queue and projects only bounded incumbent evidence", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const initial = prepareMakerReview(input);
		if (initial.kind !== "review") throw Error("expected review");
		const pattern = initial.packet.patterns[0];
		if (!pattern) throw Error("expected pattern");
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(pattern.id),
			causeClass: "same-cause",
			evidenceIds: [
				pattern.id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			claim: "old finding",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "high",
			blockers: "blocked",
			falsifier: "no loss",
			nextMeasurement: "next market",
		};
		const saved = finishMakerReview(initial, JSON.stringify(report));
		const old = saved.state.pending[0] as Record<string, unknown>;
		const previous = {
			...saved.state,
			pending: [
				{ ...old, claim: "x".repeat(5000), secretHistory: "must-not-leak" },
				...Array.from({ length: 31 }, (_, i) => ({
					causeClass: `legacy-${i}`,
				})),
			],
		};
		const next = prepareMakerReview({
			...input,
			previous,
			rows: [{ ...row, netUsdc: "-6" }, input.rows[1]],
			observationId: "new-observation",
		});
		if (next.kind !== "review") throw Error("expected review");
		expect(next.packet.incumbent).toMatchObject({
			untrusted: true,
			causeClass: "same-cause",
			claim: "x".repeat(250),
		});
		expect(JSON.stringify(next.packet.incumbent)).not.toContain(
			"must-not-leak",
		);
		const updated = finishMakerReview(
			next,
			JSON.stringify({
				...report,
				claim: "new finding",
				blockers: "none",
				effort: "low",
			}),
		);
		expect(updated.state.pending).toHaveLength(32);
		expect(updated.state.pending[0]).toMatchObject({
			causeClass: "same-cause",
			claim: "new finding",
			observationId: "new-observation",
		});
		expect(
			updated.state.pending.filter(
				(v) => (v as { causeClass?: string }).causeClass === "same-cause",
			),
		).toHaveLength(1);
		expect(updated.state.queueFull).toBe(false);
	});
	it("retires only the finding linked to a checked refutation after revision", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const first = prepareMakerReview(input);
		if (first.kind !== "review") throw Error("expected review");
		const id = first.packet.patterns[0]?.id;
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(id),
			causeClass: "original",
			evidenceIds: [
				id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			claim: "possible loss association",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "low",
			blockers: "none",
			falsifier: "no loss",
			nextMeasurement: "next",
			prediction: {
				test: "original test",
				dueAt: "2026-01-02T00:00:00.000Z",
				status: "pending",
			},
		};
		const initial = finishMakerReview(first, JSON.stringify(report));
		const expired = prepareMakerReview({
			...input,
			previous: initial.state,
			rows: [row],
			windowStart: "2025-12-30T00:00:00.000000Z",
			now: "2026-01-02T00:00:00.000Z",
		});
		if (expired.kind !== "review") throw Error("expected due review");
		expect(expired.packet.predictions[0]?.comparable).toBe(false);
		expect(JSON.stringify(expired.packet)).not.toContain("cohortHash");
		expect(() =>
			finishMakerReview(
				expired,
				JSON.stringify({
					...report,
					verdict: "gap",
					prediction: undefined,
					predictionChecks: [
						{ test: "original test", status: "refuted", evidenceIds: [id] },
					],
				}),
			),
		).toThrow(/comparable/);
		for (const rows of [
			[{ ...row, pairedNetUsdc: null }, input.rows[1]],
			[...input.rows, { ...row, conditionId: "new-member" }],
		]) {
			const changed = prepareMakerReview({
				...input,
				previous: initial.state,
				rows,
				now: "2026-01-02T00:00:00.000Z",
			});
			if (changed.kind !== "review") throw Error("expected due review");
			expect(changed.packet.predictions[0]?.comparable).toBe(false);
		}
		const other = {
			...(initial.state.pending[0] as object),
			causeClass: "other",
			prediction: undefined,
			predictionTests: [],
		};
		const next = prepareMakerReview({
			...input,
			previous: {
				...initial.state,
				pending: [...initial.state.pending, other],
			},
			rows: [{ ...row, netUsdc: "-6" }, input.rows[1]],
			observationId: "revision",
		});
		if (next.kind !== "review") throw Error("expected revision");
		const revised = finishMakerReview(
			next,
			JSON.stringify({ ...report, prediction: undefined, claim: "revised" }),
		);
		const due = prepareMakerReview({
			...input,
			previous: revised.state,
			now: "2026-01-02T00:00:00.000Z",
		});
		if (due.kind !== "review") throw Error("expected due review");
		const check = {
			test: "original test",
			status: "refuted",
			evidenceIds: [due.packet.patterns[0]?.id],
		};
		const gap = {
			...report,
			verdict: "gap",
			causeClass: "different",
			prediction: undefined,
			predictionChecks: [check],
		};
		const unresolved = finishMakerReview(
			due,
			JSON.stringify({
				...gap,
				predictionChecks: [{ ...check, status: "unresolved" }],
			}),
		);
		expect(unresolved.state.pending).toHaveLength(2);
		const result = finishMakerReview(due, JSON.stringify(gap));
		const replacement = finishMakerReview(
			due,
			JSON.stringify({
				...report,
				causeClass: "replacement",
				prediction: undefined,
				predictionChecks: [check],
			}),
		);
		expect(
			replacement.state.pending.map(
				(p) => (p as { causeClass: string }).causeClass,
			),
		).toEqual(expect.arrayContaining(["other", "replacement"]));
		expect(replacement.state.pending).toHaveLength(2);
		const duplicate = finishMakerReview(
			next,
			JSON.stringify({
				...report,
				causeClass: "duplicate",
				prediction: report.prediction,
			}),
		);
		const duplicateDue = prepareMakerReview({
			...input,
			previous: duplicate.state,
			now: "2026-01-02T00:00:00.000Z",
		});
		if (duplicateDue.kind !== "review") throw Error("expected due review");
		const duplicateResult = finishMakerReview(
			duplicateDue,
			JSON.stringify(gap),
		);
		expect(
			duplicateResult.state.pending.map(
				(p) => (p as { causeClass: string }).causeClass,
			),
		).toEqual(expect.arrayContaining(["duplicate", "other"]));
		expect(duplicateResult.state.pending).toHaveLength(2);
		expect(
			result.state.pending.map((p) => (p as { causeClass: string }).causeClass),
		).toEqual(["other"]);
		expect(result.state.lastReview).toMatchObject({
			dispositions: expect.arrayContaining([
				{
					causeClass: "original",
					disposition: "abandon",
					predictionTests: ["original test"],
				},
			]),
			report: { verdict: "gap" },
		});
		expect(() =>
			finishMakerReview(
				due,
				JSON.stringify({
					...gap,
					predictionChecks: [{ ...check, evidenceIds: Array(17).fill(id) }],
				}),
			),
		).toThrow();
	});
	it("sums exact decimals and rounds once with ties toward positive infinity", async () => {
		const { sumMakerNetMicros } = await import("../src");
		expect(sumMakerNetMicros(["0.0000004", "0.0000004"])).toBe(1n);
		expect(sumMakerNetMicros(["-0.0000005"])).toBe(0n);
		expect(sumMakerNetMicros(["-5.0078125"])).toBe(-5007812n);
		expect(sumMakerNetMicros(["-5", "-0.00781251"])).toBe(-5007813n);
		expect(sumMakerNetMicros(["5.0078125"])).toBe(5007813n);
		expect(
			sumMakerNetMicros(["9007199254740993.0000005", "-9007199254740993"]),
		).toBe(1n);
	});
	it("ranks exact unrounded losses even when displayed micros tie", async () => {
		const { prepareMakerReview } = await import("../src");
		const review = prepareMakerReview({
			...input,
			rows: [
				{ ...row, netUsdc: "-1.00000049", config: "a" },
				{
					...row,
					conditionId: "synthetic-b",
					netUsdc: "-1.00000040",
					config: "b",
				},
			],
		});
		if (review.kind !== "review") throw Error("expected review");
		expect(review.packet.patterns.map((p) => p.config)).toEqual(["a", "b"]);
		expect(review.packet.patterns.map((p) => p.netUsdc)).toEqual([
			"-1.000000",
			"-1.000000",
		]);
	});

	it("ignores decimal formatting noise, and accepts a fenced receipt state", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview(input);
		if (review.kind !== "review") throw Error("expected review");
		const report = {
			schemaVersion: 2,
			verdict: "gap",
			evidenceIds: [review.packet.patterns[0]?.id],
			causeClass: "unknown",
			claim: "unknown",
			alternative: "unknown",
			estimatedRecovery: "unknown",
			effort: "unknown",
			blockers: "unknown",
			falsifier: "unknown",
			nextMeasurement: "unknown",
		};
		const saved = finishMakerReview(review, JSON.stringify(report));
		const previous = {
			...saved.state,
			pendingReceipt: {
				runId: "synthetic-run",
				userId: "synthetic-user",
				receipt: "synthetic-receipt",
			},
		};
		expect(
			prepareMakerReview({
				...input,
				previous,
				rows: [
					{ ...row, netUsdc: "-5.0000" },
					{
						...row,
						conditionId: "synthetic-b",
						netUsdc: "1",
						resolvedAt: "2025-12-29T00:00:00.000000Z",
					},
				],
			}).kind,
		).toBe("skip");
	});
	it("prioritizes an actionable supported finding over a blocked larger loss and rejects causal certainty", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const first = prepareMakerReview(input);
		if (first.kind !== "review") throw Error("expected review");
		const pattern = first.packet.patterns[0];
		if (!pattern) throw Error("expected pattern");
		const old = {
			causeClass: "blocked",
			blockers: "sandbox unavailable",
			effort: "high",
			estimatedRecovery: "unknown",
			evidenceIds: [pattern.id],
			patterns: [{ ...pattern, netUsdc: "-100.000000" }],
		};
		const review = { ...first, state: { ...first.state, pending: [old] } };
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(pattern.id),
			evidenceIds: [
				pattern.id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			causeClass: "actionable",
			claim: "possible loss association",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "low",
			blockers: "none",
			falsifier: "no loss",
			nextMeasurement: "new result",
		};
		const result = finishMakerReview(review, JSON.stringify(report));
		expect(
			result.state.pending.map((p) => (p as { causeClass: string }).causeClass),
		).toEqual(["actionable", "blocked"]);
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({ ...report, claim: "Planner caused the loss" }),
			),
		).toThrow(/causal certainty/);
	});

	it("requires matching-work for a proposal", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview(input);
		if (review.kind !== "review") throw Error("expected review");
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			ranking: rank(review.packet.patterns[0]?.id),
			evidenceIds: [
				review.packet.patterns[0]?.id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
			],
			causeClass: "loss",
			claim: "loss",
			alternative: "noise",
			estimatedRecovery: "unknown",
			effort: "unknown",
			blockers: "none",
			falsifier: "no loss",
			nextMeasurement: "new result",
		};
		expect(() => finishMakerReview(review, JSON.stringify(report))).toThrow(
			/governing evidence/,
		);
	});
	it("ranks structured recovery and freezes the explicit prediction subject", async () => {
		const { prepareMakerReview, finishMakerReview } = await import("../src");
		const review = prepareMakerReview({
			...input,
			rows: [
				row,
				input.rows[1],
				{ ...row, conditionId: "c", config: "other", netUsdc: "-10" },
				{ ...row, conditionId: "d", config: "other", netUsdc: "1" },
			],
		});
		if (review.kind !== "review") throw Error("expected review");
		const [alternative, primary] = review.packet.patterns;
		if (!alternative || !primary) throw Error("expected patterns");
		const report = {
			schemaVersion: 2,
			verdict: "proposal",
			causeClass: "one",
			evidenceIds: [
				alternative.id,
				primary.id,
				"quant-mm-research-canon",
				"quant-proof-checklist",
				"poly-strategy-index",
				"market-making-roadmap",
				"poly-capital-allocation",
				"planner-source",
				"matching-work",
			],
			ranking: { ...rank(primary.id), recoverableUsdc: "1" },
			claim: "possible",
			alternative: "noise",
			estimatedRecovery: "uncertain",
			effort: "low effort",
			blockers: "no blockers",
			falsifier: "no loss",
			nextMeasurement: "next",
			prediction: {
				test: "test primary",
				status: "pending",
				dueAt: "2026-01-02T00:00:00.000Z",
			},
		};
		const first = finishMakerReview(review, JSON.stringify(report));
		expect(first.state.predictions[0]?.baseline?.patternId).toBe(primary.id);
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({
					...report,
					ranking: { ...report.ranking, recoverableUsdc: "999" },
				}),
			),
		).toThrow(/exceeds observed loss/);
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({ ...report, ranking: undefined }),
			),
		).toThrow(/primary pattern/);
		expect(() =>
			finishMakerReview(
				review,
				JSON.stringify({
					...report,
					verdict: "gap",
					prediction: { ...report.prediction },
					ranking: undefined,
				}),
			),
		).toThrow(/baseline pattern/);
		const next = { ...review, state: first.state };
		const second = finishMakerReview(
			next,
			JSON.stringify({
				...report,
				causeClass: "two",
				prediction: undefined,
				ranking: { ...report.ranking, recoverableUsdc: "3" },
				effort: "large prose",
				blockers: "blocked prose",
			}),
		);
		expect(
			second.state.pending.map((p) => (p as { causeClass: string }).causeClass),
		).toEqual(["two", "one"]);
		const rephrased = finishMakerReview(
			next,
			JSON.stringify({
				...report,
				causeClass: "two",
				prediction: undefined,
				ranking: { ...report.ranking, recoverableUsdc: "3" },
				effort: "low",
				blockers: "none",
			}),
		);
		expect(
			rephrased.state.pending.map(
				(p) => (p as { causeClass: string }).causeClass,
			),
		).toEqual(["two", "one"]);
	});
});

it("runs one compiled maker judgment without tools", async () => {
	const { createInProcGraphRunner } = await import(
		"@cogni/shared-langgraph-graphs/inproc"
	);
	const calls: unknown[] = [];
	const runner = createInProcGraphRunner({
		createGraph: createPolyAlgorithmEvaluationGraph,
		completionFn: (request) => {
			calls.push(request);
			return {
				stream: (async function* () {
					yield { type: "text_delta" as const, delta: "fixed judgment" };
				})(),
				final: Promise.resolve({
					ok: true as const,
					content: "fixed judgment",
					finishReason: "stop" as const,
				}),
			};
		},
		createToolExecFn: () => async () => {
			throw new Error("unexpected tool");
		},
		toolContracts: [],
		request: {
			runId: "synthetic-run",
			messages: [
				{ role: "user", content: "POLY_MAKER_REVIEW_V2\nSynthetic evidence" },
			],
			configurable: { model: "test", toolIds: [] },
		},
	});
	const events = [];
	for await (const event of runner.stream) events.push(event);
	const result = await runner.final;
	expect(result).toEqual(expect.objectContaining({ ok: true }));
	expect(calls).toHaveLength(1);
	expect((calls[0] as { tools?: unknown[] }).tools ?? []).toEqual([]);
	expect(JSON.stringify(events)).toContain("fixed judgment");
});
