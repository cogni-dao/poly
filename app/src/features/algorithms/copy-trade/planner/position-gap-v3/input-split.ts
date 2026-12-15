// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-v3/input-split`
 * Purpose: Split one complete planner input into content-addressed decision
 *   facts and per-run facts, and join them back byte-identically.
 * Scope: Pure functions over plain data. No DB, clock, env, logger or network.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `join(split(x))` equals `x` except for the metadata
 *     keys named below, which the planner never reads.
 *   - RUN_FACTS_ARE_NOT_HASHED — the clock, venue quotes, refresh stamps and the
 *     cash observation block never enter the input snapshot id.
 *   - UNKNOWN_KEYS_STAY_FACTS — only the named keys leave the facts. A key added
 *     later stays a decision fact until a reviewed change moves it.
 *   - PLANNER_SEES_JOINED_INPUT — the runtime and replay both hand the planner
 *     `join(facts, runFacts)`, so a replay reads the same bytes as the run did.
 * Side-effects: none
 * Links: task.1791071031, story.5034,
 *   https://poly.cognidao.org/knowledge/positiongap-input-snapshot-size
 * @internal
 */

import type {
	PositionGapBookInputV1,
	PositionGapVenueConditionV1,
} from "./model";

/** Contract version of the hashed, stored facts part. */
export const POSITION_GAP_INPUT_CONTRACT_V3 = "position-gap-book-input-v3";

/** Target-book snapshot keys that are refresh stamps, not book facts. */
const SNAPSHOT_FACT_KEYS = [
	"version",
	"targetWallet",
	"complete",
	"conditions",
] as const;

/** Presentation fields. The planner never reads them (`endDate` is metadata only). */
const CONDITION_METADATA_KEYS = [
	"marketTitle",
	"marketSlug",
	"eventTitle",
	"eventSlug",
	"endDate",
] as const;
const TOKEN_METADATA_KEYS = ["outcome", "oppositeOutcome"] as const;

type Plain = Record<string, unknown>;

/** Per-run observations. Stored on `poly_position_gap_runs.run_facts`. */
export type PositionGapRunFactsV1 = Readonly<{
	nowMs: number;
	venues: readonly PositionGapVenueConditionV1[];
	/** Block shared by the target cash reads and the Data API source proof. */
	targetCashObservedBlock: number;
	/** Snapshot id, refresh times, expiry and refresh stats. */
	snapshot: Readonly<Record<string, unknown>>;
}>;

/** The hashed and stored part: every decision fact, nothing per run. */
export type PositionGapBookFactsV3 = Readonly<Record<string, unknown>>;

function isPlain(value: unknown): value is Plain {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function without(value: unknown, keys: readonly string[]): unknown {
	if (!isPlain(value)) return value;
	const out: Plain = {};
	for (const [key, nested] of Object.entries(value)) {
		if (!keys.includes(key)) out[key] = nested;
	}
	return out;
}

function stripCondition(condition: unknown): unknown {
	const stripped = without(condition, CONDITION_METADATA_KEYS);
	if (!isPlain(stripped) || !Array.isArray(stripped.tokens)) return stripped;
	return {
		...stripped,
		tokens: stripped.tokens.map((token) => without(token, TOKEN_METADATA_KEYS)),
	};
}

export function splitPositionGapInput(input: PositionGapBookInputV1): {
	facts: PositionGapBookFactsV3;
	runFacts: PositionGapRunFactsV1;
} {
	const { nowMs, venues, targetCashObservedBlock, snapshot, ...rest } =
		input as PositionGapBookInputV1 & Plain;
	const book: Plain = isPlain(snapshot) ? snapshot : {};
	const factSnapshot: Plain = {};
	const stamps: Plain = {};
	for (const [key, value] of Object.entries(book)) {
		if ((SNAPSHOT_FACT_KEYS as readonly string[]).includes(key)) {
			factSnapshot[key] =
				key === "conditions" && Array.isArray(value)
					? value.map(stripCondition)
					: value;
		} else {
			stamps[key] = value;
		}
	}
	return {
		facts: { ...rest, snapshot: factSnapshot },
		runFacts: {
			nowMs,
			venues,
			targetCashObservedBlock,
			snapshot: stamps,
		},
	};
}

/** Rebuild the exact planner input of one run. Replay and the runtime both call this. */
export function joinPositionGapInput(
	facts: PositionGapBookFactsV3,
	runFacts: PositionGapRunFactsV1,
): PositionGapBookInputV1 {
	const snapshot = isPlain(facts.snapshot) ? facts.snapshot : {};
	return {
		...facts,
		nowMs: runFacts.nowMs,
		venues: runFacts.venues,
		targetCashObservedBlock: runFacts.targetCashObservedBlock,
		snapshot: { ...snapshot, ...runFacts.snapshot },
	} as unknown as PositionGapBookInputV1;
}
