// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * task.1791071031: the Position-gap input snapshot id hashes decision facts
 * only. Per-run facts (clock, quotes with their read time, refresh stamps)
 * ride on the run row, and replay joins the two back into the exact planner
 * input. story.5035 (contract v4): the event slug, ratio and entered markets
 * are decision facts.
 */
import {
	BLOCK,
	CONFIG,
	input,
	NOW,
	REVISION,
} from "@tests/_fixtures/copy-trade/position-gap-input";
import { describe, expect, it } from "vitest";

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
	hashCanonical,
} from "@/features/copy-trade/algorithm-registry";
import { planPositionGapBook } from "@/features/copy-trade/position-gap-v3/batch-plan";
import {
	joinPositionGapInput,
	POSITION_GAP_INPUT_CONTRACT_V4,
	splitPositionGapInput,
} from "@/features/copy-trade/position-gap-v3/input-split";
import type { PositionGapBookInputV1 } from "@/features/copy-trade/position-gap-v3/model";

const definition = ALGORITHM_DEFINITIONS["poly.copy-mirror.position-gap"];

function evaluate(value: PositionGapBookInputV1) {
	return evaluateAlgorithm({
		definition,
		input: value,
		config: CONFIG,
		implementationRevision: REVISION,
		assignmentId: "assignment-1",
		correlationId: "position-gap:test",
	});
}

/** What the database does to jsonb: a JSON round trip. */
function stored<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

describe("Position-gap input split (task.1791071031)", () => {
	it("binds the v4 input contract and market-entry identity into the registered definition", () => {
		expect(definition.inputContractVersion).toBe(
			POSITION_GAP_INPUT_CONTRACT_V4,
		);
		expect(POSITION_GAP_INPUT_CONTRACT_V4).toBe("position-gap-book-input-v4");
		expect(definition.codeVersion).toBe("position-gap-v3/market-entry-v1");
		expect(definition.configSchemaVersion).toBe("position-gap-config-v2");
	});

	it("blocks with zero actions when the input ratio disagrees with the config", () => {
		const run = evaluateAlgorithm({
			definition,
			input: { ...input(), ratio: 0.5 },
			config: CONFIG,
			implementationRevision: REVISION,
			assignmentId: "assignment-1",
			correlationId: "position-gap:test",
		});
		expect(run.decision).toMatchObject({
			status: "blocked",
			reason: "invalid_input",
			orders: [],
			cancellations: [],
		});
	});

	it("reuses one input_snapshot_id when only the run facts differ", () => {
		const first = evaluate(input());
		const later = input();
		const next = {
			...later,
			nowMs: NOW + 30_000,
			venues: [
				{
					...later.venues[0],
					quotes: [
						{
							...later.venues[0]?.quotes[0],
							bestAsk: 0.52,
							observedAtMs: NOW + 29_000,
						},
					],
				},
			],
			targetCashObservedBlock: BLOCK + 13,
			snapshot: {
				...later.snapshot,
				snapshotId: "snapshot-2",
				fullRefreshAtMs: NOW + 1,
				updatedAtMs: NOW + 2,
				expiresAtMs: NOW + 60_000,
				refreshStats: {
					...later.snapshot.refreshStats,
					dataApiCalls: 5,
					sourceComputedAt: "2026-10-08T02:30:29.000Z",
					sourceMaxSyncedBlock: BLOCK + 13,
				},
			},
		} as PositionGapBookInputV1;
		const second = evaluate(next);
		expect(second.lineage.input_snapshot_id).toBe(
			first.lineage.input_snapshot_id,
		);
		expect(second.inputSnapshot.canonical_input).toEqual(
			first.inputSnapshot.canonical_input,
		);
		expect(second.runFacts).not.toEqual(first.runFacts);
		expect(second.runFacts).toMatchObject({
			nowMs: NOW + 30_000,
			targetCashObservedBlock: BLOCK + 13,
			snapshot: { snapshotId: "snapshot-2" },
		});
	});

	it("keeps run facts and presentation metadata out of the stored facts", () => {
		const { inputSnapshot } = evaluate(input());
		const text = JSON.stringify(inputSnapshot.canonical_input);
		for (const absent of [
			"nowMs",
			"venues",
			"bestAsk",
			"observedAtMs",
			"snapshotId",
			"updatedAtMs",
			"expiresAtMs",
			"refreshStats",
			"targetCashObservedBlock",
			"marketTitle",
			"marketSlug",
			"eventTitle",
			"endDate",
			"oppositeOutcome",
		]) {
			expect(text).not.toContain(absent);
		}
		expect(text).toContain("condition-1-yes");
		// The market key of the entry gate is a decision fact.
		expect(text).toContain('"eventSlug":"weather"');
		expect(text).toContain('"enteredMarkets"');
	});

	it.each([
		[
			"a target mark",
			(value: PositionGapBookInputV1) => {
				const token = value.snapshot.conditions[0]?.tokens[0];
				if (token) (token as { markPrice: number }).markPrice = 0.55;
			},
		],
		[
			"a target share count",
			(value: PositionGapBookInputV1) => {
				const token = value.snapshot.conditions[0]?.tokens[0];
				if (token) (token as { shares: number }).shares = 11;
			},
		],
		[
			"a cohort",
			(value: PositionGapBookInputV1) => {
				const cohort = value.cohorts[0];
				if (cohort) {
					(cohort as { acquiredMirrorShares: number }).acquiredMirrorShares = 1;
				}
			},
		],
		[
			"a holding",
			(value: PositionGapBookInputV1) => {
				(value.holdings as PositionGapBookInputV1["holdings"][number][]).push({
					conditionId: "condition-1",
					tokenId: "condition-1-yes",
					shares: 2,
				});
			},
		],
		[
			"wallet cash",
			(value: PositionGapBookInputV1) => {
				(value as { actualWalletCashUsdc: number }).actualWalletCashUsdc = 9;
			},
		],
		[
			"target cash",
			(value: PositionGapBookInputV1) => {
				(value as { targetCashPusdUsdc: number }).targetCashPusdUsdc = 5;
			},
		],
		[
			"an event slug",
			(value: PositionGapBookInputV1) => {
				const condition = value.snapshot.conditions[0];
				if (condition) {
					(condition as { eventSlug: string }).eventSlug = "weather-2";
				}
			},
		],
		[
			"an entered market's pinned ratio",
			(value: PositionGapBookInputV1) => {
				(value as { enteredMarkets: unknown }).enteredMarkets = [
					{ marketKey: "weather", ratio: 0.5 },
				];
			},
		],
	])("changes the id when %s changes", (_name, mutate) => {
		const base = evaluate(input());
		const changed = input();
		mutate(changed);
		expect(evaluate(changed).lineage.input_snapshot_id).not.toBe(
			base.lineage.input_snapshot_id,
		);
	});

	it("joins the split back into the same planner input", () => {
		const original = input();
		const { facts, runFacts } = splitPositionGapInput(original);
		const joined = joinPositionGapInput(facts, runFacts);
		const { facts: again } = splitPositionGapInput(joined);
		expect(hashCanonical(again)).toBe(hashCanonical(facts));
		expect(joined.nowMs).toBe(original.nowMs);
		expect(joined.venues).toEqual(original.venues);
		expect(joined.snapshot.snapshotId).toBe(original.snapshot.snapshotId);
		expect(joined.snapshot.refreshStats).toEqual(
			original.snapshot.refreshStats,
		);
	});

	it("plans the same on the joined input as on the full input (metadata is not a decision fact)", () => {
		const original = input();
		const { facts, runFacts } = splitPositionGapInput(original);
		expect(planPositionGapBook(joinPositionGapInput(facts, runFacts))).toEqual(
			planPositionGapBook(original),
		);
	});

	it("replays a recorded run byte-identically from the stored snapshot plus run row", () => {
		const run = evaluate(input());
		const plan = run.decision.diagnostics.source_plan;
		expect(plan).toBeDefined();
		// The database stores canonical_input and run_facts as jsonb.
		const canonicalInput = stored(run.inputSnapshot.canonical_input);
		const runFacts = stored(run.runFacts);
		const replayInput = joinPositionGapInput(
			canonicalInput as Parameters<typeof joinPositionGapInput>[0],
			runFacts as Parameters<typeof joinPositionGapInput>[1],
		);
		expect(planPositionGapBook(replayInput)).toEqual(plan);
		// Same planner input, same hash of the joined bytes.
		const { facts, runFacts: splitAgain } = splitPositionGapInput(replayInput);
		expect(hashCanonical(facts)).toBe(
			hashCanonical(run.inputSnapshot.canonical_input),
		);
		expect(hashCanonical(splitAgain)).toBe(hashCanonical(run.runFacts));
	});

	it("keeps an unrelated family on a whole-input hash", () => {
		const fill = ALGORITHM_DEFINITIONS["poly.copy-mirror.min-bet"];
		expect(fill.splitInput).toBeUndefined();
		expect(fill.joinInput).toBeUndefined();
	});
});
