// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	DEFAULT_MACRO_PARITY_ALLOWED_SERIES,
	isMacroEthicsBanned,
	MACRO_PARITY_RANKER_ABSENT_VERSION,
	MACRO_PARITY_RANKER_CONFIG,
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
	it("admits all 7 whitelisted BLS/BEA series and blocks KXGDP/KXFED/foreign/non-NFP", () => {
		expect([...DEFAULT_MACRO_PARITY_ALLOWED_SERIES]).toEqual([
			"KXCPI",
			"KXCPICORE",
			"KXCPICOREYOY",
			"KXCPIYOY",
			"KXPAYROLLS",
			"KXPCECORE",
			"KXU3",
		]);
		const seriesFixture = (seriesTicker: string, idx: number) => {
			if (seriesTicker === "KXPAYROLLS") {
				return candidate({
					conditionId: `0xok-${idx}`,
					seriesTicker,
					eventSlug: "how-many-jobs-added-in-december-20270108",
					eventTitle: "How many jobs added in December?",
					bracketLabel: "0 to 25k",
					question: "Will 0 to 25k jobs be added in December?",
				});
			}
			if (seriesTicker === "KXCPI") {
				return candidate({
					conditionId: `0xok-${idx}`,
					seriesTicker,
					eventSlug: "us-cpi-mom-january-2027",
					eventTitle: "US CPI Monthly January 2027",
					question: "Will US CPI MoM be 2.6% in January 2027?",
				});
			}
			if (seriesTicker === "KXCPICORE") {
				return candidate({
					conditionId: `0xok-${idx}`,
					seriesTicker,
					eventSlug: "us-core-cpi-mom-january-2027",
					eventTitle: "US Core CPI Monthly January 2027",
					question: "Will US Core CPI MoM be 2.6% in January 2027?",
				});
			}
			if (seriesTicker === "KXPCECORE") {
				return candidate({
					conditionId: `0xok-${idx}`,
					seriesTicker,
					eventSlug: "us-core-pce-mom-december-2026",
					eventTitle: "US Core PCE MoM December 2026",
					question: "Will US Core PCE MoM be 0.2% in December 2026?",
					bracketLabel: "0.2%",
				});
			}
			if (seriesTicker === "KXU3") {
				return candidate({
					conditionId: `0xok-${idx}`,
					seriesTicker,
					eventSlug: "us-unemployment-rate-january-2027",
					eventTitle: "US Unemployment Rate January 2027",
					question: "Will US unemployment rate be 4.1% in January 2027?",
					bracketLabel: "4.1%",
				});
			}
			return candidate({ conditionId: `0xok-${idx}`, seriesTicker });
		};
		const markets = [
			...DEFAULT_MACRO_PARITY_ALLOWED_SERIES.map((seriesTicker, idx) =>
				seriesFixture(seriesTicker, idx),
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
				eventSlug: "us-cpi-mom-jan-2027",
				eventTitle: "US CPI MoM January 2027",
				question: "Will CPI be 2.6% after Fed meeting?",
			}),
			candidate({
				conditionId: "0xunk-1",
				seriesTicker: "KXUNKNOWN",
			}),
			candidate({
				conditionId: "0xfor-ca",
				seriesTicker: "KXU3",
				eventSlug: "december-unemployment-rate-canada",
				eventTitle: "Canada December Unemployment Rate",
			}),
			candidate({
				conditionId: "0xfor-ca-underscore",
				seriesTicker: "KXCPI",
				eventSlug: "december_canada_cpi",
				eventTitle: "December CPI",
			}),
			candidate({
				conditionId: "0xfor-uk-1",
				seriesTicker: "KXU3",
				eventSlug: "uk-dec-2026",
				eventTitle: "U.K. Unemployment Rate December 2026",
			}),
			candidate({
				conditionId: "0xfor-uk-2",
				seriesTicker: "KXCPI",
				eventSlug: "macro-dec-2026",
				eventTitle: "u.k. cpi",
			}),
			candidate({
				conditionId: "0xfor-uk-3",
				seriesTicker: "KXCPI",
				eventSlug: "u.k.-cpi-december-2026",
				eventTitle: "December CPI",
			}),
			candidate({
				conditionId: "0xfor-ar",
				seriesTicker: "KXCPIYOY",
				eventSlug: "december-2026-inflation-argentina-annual",
				eventTitle: "Argentina Annual Inflation December 2026",
			}),
			candidate({
				conditionId: "0xfor-mx",
				seriesTicker: "KXU3",
				eventSlug: "december-unemployment-rate-mexico",
				eventTitle: "Mexico December Unemployment Rate",
			}),
			candidate({
				conditionId: "0xperiod-pce-yoy",
				seriesTicker: "KXPCECORE",
				eventSlug: "core-pce-yoy-december-2026",
				eventTitle: "US Core PCE YoY December 2026",
				question: "Will US Core PCE YoY be 3.3% in December 2026?",
			}),
			candidate({
				conditionId: "0xperiod-cpi-mom",
				seriesTicker: "KXCPICOREYOY",
				eventSlug: "core-cpi-mom-december-2026",
				eventTitle: "US Core CPI MoM December 2026",
				question: "Will US Core CPI MoM be 0.3% in December 2026?",
			}),
			candidate({
				conditionId: "0xjolts",
				seriesTicker: "KXPAYROLLS",
				eventSlug: "jolts-job-openings-november-2026",
				eventTitle: "JOLTS Job Openings November 2026",
				bracketLabel: "0 to 25k",
			}),
			candidate({
				conditionId: "0xpay-unemp",
				seriesTicker: "KXPAYROLLS",
				eventSlug: "how-many-jobs-added-in-december-20270108",
				eventTitle: "Unemployment and payrolls December",
				bracketLabel: "0 to 25k",
			}),
		];
		const res = rankUsMacroParityMarkets({
			markets,
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 7,
			paperSlots: 2,
		});
		expect(res.ranked).toHaveLength(7);
		expect(res.excludedByReason.blocked_series).toBe(15);
		expect(res.excludedByReason.unverified_series).toBe(1);
	});

	it("parses KXPAYROLLS-26DEC jobs brackets strictly and rejects ambiguous/missing/eq/stale candidates", () => {
		expect(parseMacroBracketOp("<0", null, "KXPAYROLLS")).toEqual({
			op: "lt",
			lo10: 0,
			hi10: null,
			unit: "jobs",
			neededK10: [0],
		});
		expect(parseMacroBracketOp("<=0", null, "KXPAYROLLS")).toEqual({
			op: "le",
			lo10: 0,
			hi10: null,
			unit: "jobs",
			neededK10: [0],
		});
		expect(parseMacroBracketOp("0 or less", null, "KXPAYROLLS")).toEqual({
			op: "le",
			lo10: 0,
			hi10: null,
			unit: "jobs",
			neededK10: [0],
		});
		expect(parseMacroBracketOp("0 to 25k", null, "KXPAYROLLS")).toEqual({
			op: "between",
			lo10: 0,
			hi10: 25000,
			unit: "jobs",
			neededK10: [0, 25000],
		});
		expect(
			parseMacroBracketOp("between 0 and 25k", null, "KXPAYROLLS"),
		).toEqual({
			op: "between",
			lo10: 0,
			hi10: 25000,
			unit: "jobs",
			neededK10: [0, 25000],
		});
		expect(parseMacroBracketOp("-25k to 0", null, "KXPAYROLLS")).toEqual({
			op: "between",
			lo10: -25000,
			hi10: 0,
			unit: "jobs",
			neededK10: [-25000, 0],
		});
		expect(parseMacroBracketOp("25k-50k", null, "KXPAYROLLS")).toEqual({
			op: "between",
			lo10: 25000,
			hi10: 50000,
			unit: "jobs",
			neededK10: [25000, 50000],
		});
		expect(parseMacroBracketOp("250k+", null, "KXPAYROLLS")).toEqual({
			op: "ge",
			lo10: 250000,
			hi10: null,
			unit: "jobs",
			neededK10: [250000],
		});
		expect(parseMacroBracketOp(">=250k", null, "KXPAYROLLS")).toEqual({
			op: "ge",
			lo10: 250000,
			hi10: null,
			unit: "jobs",
			neededK10: [250000],
		});
		expect(parseMacroBracketOp(">250k", null, "KXPAYROLLS")).toEqual({
			op: "gt",
			lo10: 250000,
			hi10: null,
			unit: "jobs",
			neededK10: [250000],
		});
		expect(parseMacroBracketOp("250k or more", null, "KXPAYROLLS")).toEqual({
			op: "ge",
			lo10: 250000,
			hi10: null,
			unit: "jobs",
			neededK10: [250000],
		});
		expect(parseMacroBracketOp("-25k or more", null, "KXPAYROLLS")).toEqual({
			op: "ge",
			lo10: -25000,
			hi10: null,
			unit: "jobs",
			neededK10: [-25000],
		});
		// Exact strike coordinates preserved (zero +/-5k or +/-50k rounding).
		expect(parseMacroBracketOp("50k-55k", null, "KXPAYROLLS")).toEqual({
			op: "between",
			lo10: 50000,
			hi10: 55000,
			unit: "jobs",
			neededK10: [50000, 55000],
		});
		// Ambiguous, unanchored trailing-zero, eq, reversed, and non-1000 labels strictly rejected.
		for (const bad of [
			"100-125",
			"0-100",
			"250+",
			"200+",
			"100+",
			"50+",
			"250+ jobs",
			"250 or more",
			"200 or more",
			"300 or higher",
			"300 or above",
			"250,000.0+",
			"10.0 or more",
			"100 or less",
			"50 or fewer",
			"150 or lower",
			"1.0 or less",
			"25k-50k+ jobs",
			"non-250k+",
			"250k to 275k+",
			"250k to 275k or more",
			"250000+1",
			"100k+50k",
			"<250",
			"<=100",
			"at most 100",
			"at least 250",
			"less than 100",
			"more than 250",
			"25k",
			"exactly 25k",
			"= 25000",
			"2.5k to 25k",
			"50k to 25k",
			"25k to 25k",
			"2.6%",
			"Other",
		]) {
			expect(parseMacroBracketOp(bad, null, "KXPAYROLLS"), bad).toBeNull();
		}

		// closeDeltaHours > 48 rejected for KXPAYROLLS-26DEC.
		const nfpRes = rankUsMacroParityMarkets({
			markets: [
				candidate({
					conditionId: "0xnfp-ok",
					seriesTicker: "KXPAYROLLS",
					eventSlug: "how-many-jobs-added-in-december-20270108",
					eventTitle: "How many jobs added in December?",
					bracketLabel: "0 to 25k",
					question: "Will 0 to 25k jobs be added in December?",
					kalshiCloseUtcMs: CLOSE + 48 * 3_600_000,
				}),
				candidate({
					conditionId: "0xnfp-delta",
					seriesTicker: "KXPAYROLLS",
					eventSlug: "how-many-jobs-added-in-december-20270108",
					eventTitle: "How many jobs added in December?",
					bracketLabel: "0 to 25k",
					question: "Will 0 to 25k jobs be added in December?",
					kalshiCloseUtcMs: CLOSE + 49 * 3_600_000,
				}),
				candidate({
					conditionId: "0xnfp-ambig",
					seriesTicker: "KXPAYROLLS",
					eventSlug: "how-many-jobs-added-in-december-20270108",
					eventTitle: "How many jobs added in December?",
					bracketLabel: "100-125",
					question: "100-125",
				}),
			],
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 3,
			paperSlots: 0,
		});
		expect(nfpRes.ranked.map((r) => r.conditionId)).toEqual(["0xnfp-ok"]);
		expect(nfpRes.ranked[0]?.parsedBracket).toEqual({
			op: "between",
			lo10: 0,
			hi10: 25000,
			unit: "jobs",
			neededK10: [0, 25000],
		});
		expect(nfpRes.excludedByReason.release_schedule_mismatch).toBe(1);
		expect(nfpRes.excludedByReason.unparseable_bracket).toBe(1);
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

	it("round-robin interleaves events deterministically and preserves maxMarketsPerEvent + held", () => {
		const cpiHigh = candidate({
			conditionId: "0xcpi-1",
			eventId: "ev-cpi",
			eventSlug: "december-cpi-yoy-2026",
			liquidityUsd: 10_000,
		});
		const cpiMid = candidate({
			conditionId: "0xcpi-2",
			eventId: "ev-cpi",
			eventSlug: "december-cpi-yoy-2026",
			liquidityUsd: 9_000,
		});
		const cpiTail = candidate({
			conditionId: "0xcpi-3",
			eventId: "ev-cpi",
			eventSlug: "december-cpi-yoy-2026",
			liquidityUsd: 8_000,
		});
		const cpiHeldTail = candidate({
			conditionId: "0xcpi-held",
			eventId: "ev-cpi",
			eventSlug: "december-cpi-yoy-2026",
			liquidityUsd: 50,
			closed: true,
		});
		const nfpTop = candidate({
			conditionId: "0xnfp-1",
			eventId: "ev-nfp",
			eventSlug: "how-many-jobs-added-in-december-20270108",
			eventTitle: "How many jobs added in December?",
			seriesTicker: "KXPAYROLLS",
			bracketLabel: "0 to 25k",
			question: "Will 0 to 25k jobs be added in December?",
			liquidityUsd: 2_000,
		});
		const nfpSecond = candidate({
			conditionId: "0xnfp-2",
			eventId: "ev-nfp",
			eventSlug: "how-many-jobs-added-in-december-20270108",
			eventTitle: "How many jobs added in December?",
			seriesTicker: "KXPAYROLLS",
			bracketLabel: "25k-50k",
			question: "Will 25k-50k jobs be added in December?",
			liquidityUsd: 1_500,
		});

		const r1 = rankUsMacroParityMarkets({
			markets: [cpiHigh, cpiMid, cpiTail, nfpTop, nfpSecond],
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 5,
			paperSlots: 0,
		});
		const r2 = rankUsMacroParityMarkets({
			markets: [nfpSecond, cpiTail, nfpTop, cpiHigh, cpiMid],
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 5,
			paperSlots: 0,
		});
		// Lower-liquidity KXPAYROLLS top brackets rank ahead of CPI tail brackets (#2 and #4).
		expect(r1.ranked.map((r) => r.conditionId)).toEqual([
			"0xcpi-1",
			"0xnfp-1",
			"0xcpi-2",
			"0xnfp-2",
			"0xcpi-3",
		]);
		expect(r1).toEqual(r2);

		// Preserves held and enforces maxMarketsPerEvent per event group.
		const capped = rankUsMacroParityMarkets(
			{
				markets: [cpiHigh, cpiMid, cpiTail, cpiHeldTail, nfpTop, nfpSecond],
				held: [{ conditionId: "0xcpi-held" }],
				nowMs: NOW,
				scanComplete: true,
				liveSlots: 6,
				paperSlots: 0,
			},
			{ ...MACRO_PARITY_RANKER_CONFIG, maxMarketsPerEvent: 2 },
		);
		expect(capped.ranked.map((r) => r.conditionId)).toEqual([
			"0xcpi-1",
			"0xnfp-1",
			"0xcpi-held",
			"0xnfp-2",
		]);
		expect(capped.excludedByReason.max_markets_per_event).toBe(2);
	});

	it("enforces R3 non-US, demonym, up/down, federal reserve, and KXPCECORE period hardenings", () => {
		const rejected = [
			candidate({
				conditionId: "0xr3-non-us-cpi",
				seriesTicker: "KXCPI",
				eventSlug: "non-us-cpi-mom-jan-2027",
				eventTitle: "Non-US CPI MoM",
			}),
			candidate({
				conditionId: "0xr3-non-us-dot",
				seriesTicker: "KXCPIYOY",
				eventSlug: "non-u.s.-inflation-jan-2027",
				eventTitle: "Non-U.S. inflation",
			}),
			candidate({
				conditionId: "0xr3-non-us-u3",
				seriesTicker: "KXU3",
				eventSlug: "non-us-unemployment-rate-jan-2027",
				eventTitle: "Non-US Unemployment Rate",
			}),
			candidate({
				conditionId: "0xr3-ex-us-jobs",
				seriesTicker: "KXPAYROLLS",
				eventSlug: "ex-us-jobs-added-jan-2027",
				eventTitle: "Ex-US Jobs Added",
				bracketLabel: "0 to 25k",
			}),
			candidate({
				conditionId: "0xr3-non-usa",
				seriesTicker: "KXCPIYOY",
				eventSlug: "non-usa-inflation-jan-2027",
				eventTitle: "Non-USA Inflation",
			}),
			candidate({
				conditionId: "0xr3-updown",
				seriesTicker: "KXU3",
				eventSlug: "us-unemployment-up-down-jan-2027",
				eventTitle: "US Unemployment up/down January 2027",
			}),
			candidate({
				conditionId: "0xr3-pce-unlabeled",
				seriesTicker: "KXPCECORE",
				eventSlug: "us-core-pce-december-2026",
				eventTitle: "US Core PCE December 2026",
				question: "Will US Core PCE be 0.2% in December 2026?",
				bracketLabel: "0.2%",
			}),
			candidate({
				conditionId: "0xr3-pce-12m",
				seriesTicker: "KXPCECORE",
				eventSlug: "us-core-pce-12-month-december-2026",
				eventTitle: "US Core PCE 12-month December 2026",
				question: "Will US Core PCE be 2.6% in December 2026?",
				bracketLabel: "2.6%",
			}),
			candidate({
				conditionId: "0xr3-cpi-yy",
				seriesTicker: "KXCPI",
				eventSlug: "us-cpi-y-y-jan-2027",
				eventTitle: "US CPI y/y January 2027",
				question: "Will US CPI y/y be 2.6% in January 2027?",
			}),
			candidate({
				conditionId: "0xr3-greek",
				seriesTicker: "KXCPI",
				eventSlug: "greek-cpi-mom-jan-2027",
				eventTitle: "Greek CPI MoM",
			}),
			candidate({
				conditionId: "0xr3-danish",
				seriesTicker: "KXCPIYOY",
				eventSlug: "danish-annual-inflation-2027",
				eventTitle: "Danish Annual Inflation",
			}),
			candidate({
				conditionId: "0xr3-singaporean",
				seriesTicker: "KXCPI",
				eventSlug: "singaporean-cpi-mom-2027",
				eventTitle: "Singaporean CPI MoM",
			}),
			candidate({
				conditionId: "0xr3-taiwanese",
				seriesTicker: "KXCPI",
				eventSlug: "taiwanese-cpi-mom-2027",
				eventTitle: "Taiwanese CPI MoM",
			}),
			candidate({
				conditionId: "0xr3-romanian",
				seriesTicker: "KXCPIYOY",
				eventSlug: "romanian-annual-inflation-2027",
				eventTitle: "Romanian Annual Inflation",
			}),
			candidate({
				conditionId: "0xr3-irish",
				seriesTicker: "KXU3",
				eventSlug: "irish-unemployment-rate-2027",
				eventTitle: "Irish Unemployment Rate",
			}),
			candidate({
				conditionId: "0xr3-filipino",
				seriesTicker: "KXCPI",
				eventSlug: "filipino-cpi-mom-2027",
				eventTitle: "Filipino CPI MoM",
			}),
			candidate({
				conditionId: "0xr3-fed-reserve",
				seriesTicker: "KXCPI",
				eventSlug: "us-cpi-mom-jan-2027",
				eventTitle: "US CPI MoM after Federal Reserve meeting",
			}),
			candidate({
				conditionId: "0xr3-rate-cut",
				seriesTicker: "KXCPI",
				eventSlug: "us-cpi-mom-rate-cut-jan-2027",
				eventTitle: "US CPI MoM rate cut",
			}),
			candidate({
				conditionId: "0xr3-rate-hikes",
				seriesTicker: "KXCPI",
				eventSlug: "us-cpi-mom-rate-hikes-jan-2027",
				eventTitle: "US CPI MoM rate hikes",
			}),
		];
		const accepted = [
			candidate({
				conditionId: "0xr3-ok-pce-mm",
				seriesTicker: "KXPCECORE",
				eventSlug: "us-core-pce-m-m-dec-2026",
				eventTitle: "Core PCE m/m December 2026",
				question: "Will US Core PCE m/m be 0.2% in December 2026?",
				bracketLabel: "0.2%",
			}),
			candidate({
				conditionId: "0xr3-ok-pce-1m",
				seriesTicker: "KXPCECORE",
				eventSlug: "us-core-pce-1-month-dec-2026",
				eventTitle: "Core PCE 1-month December 2026",
				question: "Will US Core PCE 1-month be 0.2% in December 2026?",
				bracketLabel: "0.2%",
			}),
			candidate({
				conditionId: "0xr3-ok-index-us",
				seriesTicker: "KXCPI",
				eventSlug: "consumer-price-index-us-cpi-mom-jan-2027",
				eventTitle: "Consumer Price Index US CPI MoM January 2027",
				question: "Will US CPI MoM be 0.3% in January 2027?",
				bracketLabel: "0.3%",
			}),
		];
		const res = rankUsMacroParityMarkets({
			markets: [...rejected, ...accepted],
			held: [],
			nowMs: NOW,
			scanComplete: true,
			liveSlots: 5,
			paperSlots: 0,
		});
		expect(res.ranked.map((r) => r.conditionId)).toEqual([
			"0xr3-ok-index-us",
			"0xr3-ok-pce-1m",
			"0xr3-ok-pce-mm",
		]);
		expect(res.excludedByReason.blocked_series).toBe(rejected.length);
	});
});
