// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Versioned passive replay wire data. No authority or placement capability. */
import { z } from "zod";

const stamp = z.number().finite().nonnegative();
const id = z.string().min(1).max(256);
const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const RuntimeEnvironmentSchema = z.enum([
	"candidate-a",
	"preview",
	"production",
]);
const book = z
	.object({
		bestBid: z.number().finite().nullable(),
		bestBidShares: z.number().finite().nonnegative().nullable(),
		bestAsk: z.number().finite().nullable(),
		bestAskShares: z.number().finite().nonnegative().nullable(),
		observedAtMs: stamp,
	})
	.strict();
const metadata = z
	.object({
		tickSize: z.number().positive().lt(1),
		minOrderShares: z.number().nonnegative(),
		minOrderUsdc: z.number().nonnegative().nullable(),
		feeRateBps: z.number().nonnegative().nullable(),
		negRisk: z.boolean(),
		acceptingOrders: z.boolean(),
		observedAtMs: stamp,
	})
	.strict();
export const RuntimeMakerInputSchema = z
	.object({
		nowMs: stamp,
		conditionId: id,
		tokens: z
			.array(
				z
					.object({
						tokenId: id,
						outcome: id,
						book: book.nullable(),
						metadata: metadata.nullable(),
						bookHistory: z
							.array(
								z
									.object({
										bestBid: z.number().finite(),
										bestAsk: z.number().finite(),
										observedAtMs: stamp,
									})
									.strict(),
							)
							.max(2048)
							.optional(),
					})
					.strict(),
			)
			.length(2),
		game: z
			.object({
				startedAtMs: stamp.nullable(),
				ended: z.boolean(),
				endedConfirmed: z.boolean().optional(),
				lifecyclePhase: z.enum(["pre_start", "live", "terminal"]).optional(),
				requiresLivePeriod: z.boolean().optional(),
				openingLive: z.boolean().optional(),
				period: z.string().max(64).nullable(),
				observedAtMs: stamp,
			})
			.strict()
			.nullable(),
		account: z
			.object({
				holdings: z
					.array(
						z
							.object({
								tokenId: id,
								shares: z.number().nonnegative(),
								costUsdc: z.number().nonnegative(),
							})
							.strict(),
					)
					.max(2),
				foreignExposure: z
					.array(
						z
							.object({
								tokenId: id.nullable(),
								algorithmId: id.nullable(),
								kind: z.enum(["position", "open_order"]),
							})
							.strict(),
					)
					.max(100),
				observedAtMs: stamp,
				lastFillAtByToken: z.record(id, stamp).optional(),
			})
			.strict()
			.nullable(),
		ownOrders: z
			.array(
				z
					.object({
						orderId: id,
						tokenId: id,
						level: z.number().int().nonnegative(),
						limitPrice: z.number().gt(0).lt(1),
						shares: z.number().positive(),
						placedAtMs: stamp.optional(),
						fairAtPlacement: z.number().finite().nullable().optional(),
						gameStateKeyAtPlacement: z.string().max(512).nullable().optional(),
					})
					.strict(),
			)
			.max(100),
	})
	.strict();
export const RuntimeReadRequestSchema = z
	.object({
		protocolVersion: z.literal(1),
		node: z.literal("poly"),
		environment: RuntimeEnvironmentSchema,
		controlId: z.string().uuid(),
	})
	.strict();
/** Exact durable native run; snapshot hashes intentionally omit these run facts. */
export const RuntimeSourceRunSchema = z
	.object({
		decisionId: z.string().uuid(),
		correlationId: id,
		decidedAtMs: stamp,
		implementationRevision: z.string().regex(/^[a-f0-9]{40}$/),
		inputHash: hash,
		trigger: z
			.object({
				kind: z.literal("book_change"),
				reason: id,
				observedAtMs: stamp,
			})
			.strict(),
	})
	.strict();
export const RuntimeSourceLineageSchema = z
	.object({
		algorithm_id: z.literal("poly.market-maker.two-sided"),
		algorithm_version_id: hash,
		config_hash: hash,
		input_snapshot_id: hash,
		assignment_id: id,
		correlation_id: id,
	})
	.strict();
export const RuntimeSnapshotSchema = z
	.object({
		protocolVersion: z.literal(1),
		service: z.literal("poly"),
		node: z.literal("poly"),
		environment: RuntimeEnvironmentSchema,
		buildSha: z.string().regex(/^[a-f0-9]{40}$/),
		observedAtMs: stamp,
		controlRevision: z.number().int().positive(),
		accountId: z.string().uuid(),
		executionMode: z.enum(["live", "paper"]),
		codeVersion: z.literal("market-maker/two-sided-v1"),
		sourceRun: RuntimeSourceRunSchema,
		assignmentId: id,
		algorithmId: z.literal("poly.market-maker.two-sided"),
		algorithmVersionId: hash,
		configHash: hash,
		inputSnapshotId: hash,
		inputContractVersion: z.literal("market-maker-facts-v2"),
		configSchemaVersion: z.literal("market-maker-config-v5"),
		plannerDigest: z.string().regex(/^[a-f0-9]{40}$/),
		config: z.record(z.string(), z.unknown()),
		input: RuntimeMakerInputSchema,
	})
	.strict();
export const RuntimeVersionSchema = z
	.object({
		service: z.literal("poly-trader"),
		node: z.literal("poly"),
		environment: RuntimeEnvironmentSchema,
		protocolVersion: z.literal(1),
		supportedProtocolVersions: z.array(z.literal(1)).length(1),
		buildSha: z.string().regex(/^[a-f0-9]{40}$/),
		bootId: z.string().uuid(),
		imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		configFingerprint: hash,
	})
	.strict();
export type RuntimeSnapshot = z.infer<typeof RuntimeSnapshotSchema>;
export type RuntimeReadRequest = z.infer<typeof RuntimeReadRequestSchema>;

/** Health proves passive useful work, never deployment eligibility or trading authority. */
export const RuntimeReadinessSchema = RuntimeVersionSchema.extend({
	status: z.enum(["ready", "not_ready"]),
	mode: z.literal("passive"),
	productionDispatch: z.literal("refused"),
	snapshotId: hash,
	sourceRun: RuntimeSourceRunSchema,
	sourceLineage: RuntimeSourceLineageSchema,
	replayCorrelationId: id,
	observedAtMs: stamp,
	decision: z
		.object({
			status: z.enum(["ready", "skipped", "blocked"]),
			reason: id,
			inputSnapshotId: hash,
		})
		.strict(),
}).strip();
