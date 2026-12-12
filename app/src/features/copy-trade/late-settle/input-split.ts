// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/late-settle/input-split`
 * Purpose: Split one late-settle planner input into content-addressed decision
 *   facts and per-run facts, and join them back exactly.
 * Scope: Pure functions over plain data. No DB, clock, env, logger or network.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `join(split(x))` equals `x`.
 *   - RUN_FACTS_ARE_NOT_HASHED — the clock, best ask, book observation stamps
 *     and result observation stamps never enter the input snapshot id.
 *   - INDEX_ALIGNED — runFacts.quotes[i] belongs to facts.candidates[i].
 * Side-effects: none
 * Links: task.1791071059, https://poly.cognidao.org/knowledge/position-gap-run-facts
 * @internal
 */

import type {
	LateSettleCandidate,
	LateSettlePlanInput,
	LateSettleResultFact,
	LateSettleTailHistory,
} from "./plan";

export const LATE_SETTLE_INPUT_CONTRACT_V1 = "late-settle-facts-v3";

export type LateSettleInput = LateSettlePlanInput;

type FactCandidate = Omit<
	LateSettleCandidate,
	"bestAsk" | "bookObservedAtMs" | "resultFact"
> & {
	readonly resultFact: Omit<LateSettleResultFact, "observedAtMs"> | null;
};

export type LateSettleFactsV1 = Readonly<{
	candidates: readonly FactCandidate[];
	committedCashUsdc: number;
	tailHistory: LateSettleTailHistory | null;
	assignmentStopped?: boolean | null;
}>;

export type LateSettleQuoteRunFact = Readonly<{
	bestAsk: number | null;
	bookObservedAtMs: number | null;
	resultObservedAtMs: number | null;
}>;

export type LateSettleRunFactsV1 = Readonly<{
	nowMs: number;
	quotes: readonly LateSettleQuoteRunFact[];
}>;

export function splitLateSettleInput(input: LateSettleInput): {
	facts: LateSettleFactsV1;
	runFacts: LateSettleRunFactsV1;
} {
	const candidates: FactCandidate[] = [];
	const quotes: LateSettleQuoteRunFact[] = [];
	for (const c of input.candidates) {
		const { bestAsk, bookObservedAtMs, resultFact, ...rest } = c;
		let factPart: FactCandidate["resultFact"] = null;
		let resultObservedAtMs: number | null = null;
		if (resultFact !== null) {
			const { observedAtMs, ...fact } = resultFact;
			factPart = fact;
			resultObservedAtMs = observedAtMs;
		}
		candidates.push({ ...rest, resultFact: factPart });
		quotes.push({ bestAsk, bookObservedAtMs, resultObservedAtMs });
	}
	return {
		facts: {
			candidates,
			committedCashUsdc: input.committedCashUsdc,
			tailHistory: input.tailHistory,
			...(input.assignmentStopped === undefined
				? {}
				: { assignmentStopped: input.assignmentStopped }),
		},
		runFacts: { nowMs: input.nowMs, quotes },
	};
}

/** Rebuild the exact planner input of one run. Replay and the runtime both call this. */
export function joinLateSettleInput(
	facts: LateSettleFactsV1,
	runFacts: LateSettleRunFactsV1,
): LateSettleInput {
	if (facts.candidates.length !== runFacts.quotes.length) {
		throw new Error("late-settle run facts do not align with facts");
	}
	return {
		nowMs: runFacts.nowMs,
		committedCashUsdc: facts.committedCashUsdc,
		tailHistory: facts.tailHistory,
		...(facts.assignmentStopped === undefined
			? {}
			: { assignmentStopped: facts.assignmentStopped }),
		candidates: facts.candidates.map((c, i) => {
			const q = runFacts.quotes[i] as LateSettleQuoteRunFact;
			const resultFact: LateSettleResultFact | null =
				c.resultFact === null
					? null
					: {
							...c.resultFact,
							observedAtMs: q.resultObservedAtMs ?? Number.NaN,
						};
			return {
				...c,
				bestAsk: q.bestAsk,
				bookObservedAtMs: q.bookObservedAtMs,
				resultFact,
			};
		}),
	};
}
