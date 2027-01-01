// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	DEFAULT_MACRO_PARITY_ALLOWED_SERIES,
	isMacroEthicsBanned,
	MACRO_PARITY_RANKER_ABSENT_VERSION,
	MACRO_PARITY_RANKER_SELECTOR_ID,
	MACRO_PARITY_RANKER_VERSION,
	type MacroParityCandidateInput,
	parseMacroBracketOp,
	rankMacroParityAtVersion,
	rankUsMacroParityMarkets,
	resolveMacroParityRankerVersion,
} from "@/features/algorithms/selectors";

const NOW = Date.parse("2026-12-30T15:00:00.000Z");
const CLOSE = NOW + 10 * 24 * 3_600_000;

function candidate(
	overrides: Partial<MacroParityCandidateInput> = {},
): MacroParityCandidateInput {
	return {
		conditionId: "0xcond-1",
		eventId: "ev-1",
		eventSlug: "january-inflation-us-annual-2027",
		eventTitle: "US Annual Inflation January 2027",
		seriesTicker: "KXCPIYOY",
		bracketLabel: "2.6%",
		question: "Will US annual inflation be 2.6% in January 2027?",
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.01,
		minOrderShares: 5,
		closed: false,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		polyCloseUtcMs: CLOSE,
		kalshiCloseUtcMs: CLOSE,
		liquidityUsd: 5_000,
		spreadCents: 4,
		...overrides,
	};
}

describe("macro-parity-ranker bracket parser", () => {
	it("parses all 6 exact 0.1% integer-tenths ops including unicode symbols", () => {
		expect(parseMacroBracketOp("2.6%")).toEqual({
			op: "eq",
			lo10: 26,
			hi10: 26,
			neededK10: [25, 26],
		});
		expect(parseMacroBracketOp("Exactly 0.0%")).toEqual({
			op: "eq",
			lo10: 0,
			hi10: 0,
			neededK10: [-1, 0],
		});
		expect(parseMacroBracketOp("", "Will CPI decrease by 0.2%?")).toEqual({
			op: "eq",
			lo10: -2,
			hi10: -2,
			neededK10: [-3, -2],
		});
		expect(parseMacroBracketOp("", "Will CPI increase by 0.3%?")).toEqual({
			op: "eq",
			lo10: 3,
			hi10: 3,
			neededK10: [2, 3],
		});
		expect(parseMacroBracketOp("2.5%–2.7%")).toEqual({
			op: "between",
			lo10: 25,
			hi10: 27,
			neededK10: [24, 27],
		});
		expect(parseMacroBracketOp("between −0.2% and 0.1%")).toEqual({
			op: "between",
			lo10: -2,
			hi10: 1,
			neededK10: [-3, 1],
		});
		expect(parseMacroBracketOp("2.7% to 2.5%")).toEqual({
			op: "between",
			lo10: 25,
			hi10: 27,
			neededK10: [24, 27],
		});
		expect(parseMacroBracketOp("(-1.0%)—(-0.5%)")).toEqual({
			op: "between",
			lo10: -10,
			hi10: -5,
			neededK10: [-11, -5],
		});
		expect(parseMacroBracketOp("≤ 2.4%")).toEqual({
			op: "le",
			lo10: 24,
			hi10: null,
			neededK10: [24],
		});
		expect(parseMacroBracketOp("2.4% or lower")).toEqual({
			op: "le",
			lo10: 24,
			hi10: null,
			neededK10: [24],
		});
		expect(parseMacroBracketOp("< 2.4%")).toEqual({
			op: "lt",
			lo10: 24,
			hi10: null,
			neededK10: [23],
		});
		expect(parseMacroBracketOp("below 2.4%")).toEqual({
			op: "lt",
			lo10: 24,
			hi10: null,
			neededK10: [23],
		});
		expect(parseMacroBracketOp("≥ 3.0%")).toEqual({
			op: "ge",
			lo10: 30,
			hi10: null,
			neededK10: [29],
		});
		expect(parseMacroBracketOp("3.0%+")).toEqual({
			op: "ge",
			lo10: 30,
			hi10: null,
			neededK10: [29],
		});
		expect(parseMacroBracketOp("> 3.0%")).toEqual({
			op: "gt",
			lo10: 30,
			hi10: null,
			neededK10: [30],
		});
		expect(parseMacroBracketOp("more than 3.0%")).toEqual({
			op: "gt",
			lo10: 30,
			hi10: null,
			neededK10: [30],
		});
	});

	it("rejects unparseable, degenerate, and non-tenth brackets", () => {
		expect(parseMacroBracketOp("Other")).toBeNull();
		expect(parseMacroBracketOp("Unchanged")).toBeNull();
		expect(parseMacroBracketOp("2.35%")).toBeNull();
		expect(parseMacroBracketOp("2.3% to 2.3%")).toBeNull();
		expect(parseMacroBracketOp("2025-2026")).toBeNull();
		// Non-empty unparseable bracketLabel must refuse fallback to question.
		expect(
			parseMacroBracketOp("Other", "Will CPI be 2.6% in January 2027?"),
		).toBeNull();
		expect(
			parseMacroBracketOp("Unchanged", "Will CPI increase by 0.2%?"),
		).toBeNull();
		// Guard RANGE_TO_RE against year-dash-percent and >100% bounds.
		expect(parseMacroBracketOp("2027 - 2.6%")).toBeNull();
		expect(parseMacroBracketOp("1999 - 3.0%")).toBeNull();
		expect(parseMacroBracketOp("101% - 102%")).toBeNull();
		expect(parseMacroBracketOp("105.0% to 106.0%")).toBeNull();
	});
});

describe("macro-parity-ranker admission and versioning", () => {
	it("admits all 6 whitelisted BLS/BEA series and blocks KXGDP/KXFED/unknown", () => {
		expect([...DEFAULT_MACRO_PARITY_ALLOWED_SERIES]).toEqual([
			"KXCPI",
			"KXCPICORE",
			"KXCPICOREYOY",
			"KXCPIYOY",
			"KXPCECORE",
			"KXU3",
		]);
		const markets = [
			...DEFAULT_MACRO_PARITY_ALLOWED_SERIES.map((seriesTicker, idx) =>
				candidate({ conditionId: `0xok-${idx}`, seriesTicker }),
			),
			candidate({
				conditionId: "0xgdp-1",
				seriesTicker: "KXGDP",
				eventSlug: "us-gdp-q1-2027",
				eventTitle: "US GDP Q1 2027",
			}),
			candidate({
				conditionId: "0xgdp-2",
				seriesTicker: "KXCPIYOY",
				eventTitle: "US GDP inflation proxy",
			}),
			candidate({
				conditionId: "0xfed-1",
				seriesTicker: "KXFED",
				eventSlug: "fomc-jan-2027",
				eventTitle: "FOMC Decision January 2027",
			}),
			candidate({
				conditionId: "0xfed-2",
				seriesTicker: "KXCPI",
				question: "Will CPI be 2.6% after Fed meeting?",
			}),
			candidate({
				conditionId: "0xunk-1",
				seriesTicker: "KXPAYROLLS",
			}),
		];
		const res = rankUsMacroParityMarkets({
			markets,
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 6,
			paperSlots: 2,
		});
		expect(res.ranked).toHaveLength(6);
		expect(res.excludedByReason.blocked_series).toBe(4);
		expect(res.excludedByReason.unverified_series).toBe(1);
	});

	it("hard-rejects all ethics-banned keywords without false-positiving benign text", () => {
		const bannedTerms = [
			"war",
			"military",
			"strike",
			"ceasefire",
			"invasion",
			"assassination",
			"death",
			"terrorism",
			"nuclear",
			"regime-fall",
			"regime change",
			"blockade",
			"airspace",
			"khamenei",
			"putin-out",
			"putin out",
			"xi-jinping",
			"xi jinping",
			"conflict",
		];
		for (const term of bannedTerms) {
			expect(isMacroEthicsBanned(`US macro ${term} event`), term).toBe(true);
		}
		expect(isMacroEthicsBanned("software inflation index")).toBe(false);

		const res = rankUsMacroParityMarkets({
			markets: bannedTerms.map((term, idx) =>
				candidate({
					conditionId: `0xban-${idx}`,
					eventTitle: `Macro ${term}`,
				}),
			),
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 5,
			paperSlots: 0,
		});
		expect(res.ranked).toHaveLength(0);
		expect(res.excludedByReason.ethics_banned).toBe(bannedTerms.length);
	});

	it("rejects unparseable brackets, closeDeltaHours > 48h, release freeze, and wide spreads", () => {
		const res = rankUsMacroParityMarkets({
			markets: [
				candidate({
					conditionId: "0xok-48h",
					kalshiCloseUtcMs: CLOSE + 48 * 3_600_000,
				}),
				candidate({
					conditionId: "0xdelta-49h",
					kalshiCloseUtcMs: CLOSE + 49 * 3_600_000,
				}),
				candidate({ conditionId: "0xdelta-null", kalshiCloseUtcMs: null }),
				candidate({
					conditionId: "0xbad-br",
					bracketLabel: "Other",
					question: "Other?",
				}),
				candidate({
					conditionId: "0xfreeze",
					polyCloseUtcMs: NOW + 1_800_000,
					kalshiCloseUtcMs: NOW + 1_800_000,
				}),
				candidate({ conditionId: "0xwide", spreadCents: 20 }),
			],
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 3,
			paperSlots: 0,
		});
		expect(res.ranked.map((r) => r.conditionId)).toEqual(["0xok-48h"]);
		expect(res.excludedByReason.release_schedule_mismatch).toBe(1);
		expect(res.excludedByReason.missing_field).toBe(1);
		expect(res.excludedByReason.unparseable_bracket).toBe(1);
		expect(res.excludedByReason.inside_release_freeze).toBe(1);
		expect(res.excludedByReason.wide_spread).toBe(1);
	});

	it("is deterministic across orderings, preserves held markets, and refuses partial scans", () => {
		const a = candidate({ conditionId: "0x-a", liquidityUsd: 1_000 });
		const b = candidate({ conditionId: "0x-b", liquidityUsd: 9_000 });
		const held = candidate({ conditionId: "0x-held", closed: true });
		const r1 = rankUsMacroParityMarkets({
			markets: [a, b, held],
			held: [{ conditionId: "0x-held" }],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 2,
			paperSlots: 1,
		});
		const r2 = rankUsMacroParityMarkets({
			markets: [held, b, a],
			held: [{ conditionId: "0x-held" }],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 2,
			paperSlots: 1,
		});
		expect(r1).toEqual(r2);
		expect(r1.live).toEqual(["0x-held", "0x-b"]);
		expect(r1.paper).toEqual(["0x-a"]);

		const partial = rankUsMacroParityMarkets({
			markets: [a, b, held],
			held: [{ conditionId: "0x-held" }],
			nowMs: NOW,
			scanComplete: false,
			liveSlots: 3,
			paperSlots: 2,
		});
		expect(partial.admit).toEqual([]);
		expect(partial.paper).toEqual([]);
		expect(partial.live).toEqual(["0x-held"]);
	});

	it("resolves versions with Object.hasOwn and refuses prototype keys", () => {
		expect(MACRO_PARITY_RANKER_SELECTOR_ID).toBe("macro-parity-ranker");
		expect(MACRO_PARITY_RANKER_ABSENT_VERSION).toBe("macro-parity-ranker/v1");
		const resolved = resolveMacroParityRankerVersion(undefined);
		expect(resolved?.id).toBe(MACRO_PARITY_RANKER_VERSION);
		expect(resolveMacroParityRankerVersion("macro-parity-ranker/v1")?.id).toBe(
			"macro-parity-ranker/v1",
		);
		for (const bad of [
			"unknown/v99",
			"__proto__",
			"toString",
			"constructor",
			"hasOwnProperty",
		]) {
			expect(resolveMacroParityRankerVersion(bad), bad).toBeNull();
		}
		if (!resolved) throw new Error("expected version to resolve");
		const ranked = rankMacroParityAtVersion(resolved, {
			markets: [candidate()],
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 1,
			paperSlots: 0,
		});
		expect(ranked.version).toBe("macro-parity-ranker/v1");
		expect(ranked.live).toEqual(["0xcond-1"]);
	});
});
