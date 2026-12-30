// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/negrisk-surface-matcher.ts
 * Purpose: Full active Polymarket Gamma census, deterministic Cross-Event Binary<->NegRisk date-ladder matcher with clause-equivalence audit, Track 3 <=14d INCOMPLETE_AUGMENTED partial-NO L2 check, and read-only live L2 WebSocket shadow simulator (`spike.5044` Tracks 2 & 3).
 * Scope: Standalone read-only research & shadow CLI under scripts/quant/; never places orders and never imported by production runtime.
 * Invariants:
 *   - Keys all books and fee lookups strictly by full `conditionId` + `tokenId` (never truncated hex).
 *   - Reads live `fd {r, e, to}` and `mts` tick size from `GET /clob-markets/{conditionId}`; rejects sentinel `1000`.
 *   - Computes Direction A (`NO(bin) + sum YES(NR_1..k)`, $1 lock, no CONVERSION) and Direction B (`YES(bin) + sum NO(NR_1..k)`, $k lock without CONVERSION / $1 lock with $0 CONVERSION) directly from live YES/NO L2 books at Q = 10, 25, 50 shares.
 *   - Enforces Clause-Equivalence Audit between Binary and NegRisk descriptions; flags mismatches as `CLAUSE_MISMATCH` and excludes them from executable parity.
 *   - Tracks sorted dislocation persistence quantiles and verifies `reconMaxErr === 0` in shadow mode.
 * Side-effects: Rate-limited GET requests to Gamma/CLOB, read-only WS connection in `--mode shadow`, cache/JSON writes under `.context/tmp/`.
 * Links: https://poly.cognidao.org/work/items/spike.5044, https://poly.cognidao.org/knowledge/negrisk-passive-surface-physics, https://poly.cognidao.org/knowledge/trader-balthazar
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research & shadow tool

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_MATCHER_CACHE = resolve(
	process.cwd(),
	".context/tmp/negrisk-matcher-cache",
);
export const DEFAULT_CENSUS_OUT = resolve(
	process.cwd(),
	".context/tmp/negrisk-surface-census.json",
);
export const DEFAULT_SHADOW_OUT = resolve(
	process.cwd(),
	".context/tmp/negrisk-surface-shadow.json",
);

export interface FeeDescriptor {
	r: number;
	e: number;
	to: boolean;
}

export interface ClobMarketInfo {
	c: string;
	mts?: number;
	mos?: number;
	mbf?: number;
	fd?: FeeDescriptor | null;
}

export interface BookLevel {
	price: number;
	size: number;
}

export interface NormalizedBook {
	tokenId: string;
	conditionId: string;
	bids: BookLevel[];
	asks: BookLevel[];
	bestBid: number | null;
	bestAsk: number | null;
	spread: number | null;
	tickSize: number;
	tsMs: number;
}

export interface GammaMarket {
	id?: string | number;
	conditionId?: string;
	slug?: string;
	question?: string;
	description?: string;
	groupItemTitle?: string;
	endDate?: string;
	startDate?: string;
	active?: boolean;
	closed?: boolean;
	negRisk?: boolean;
	negRiskMarketID?: string;
	enableOrderBook?: boolean;
	volume?: string | number;
	volumeNum?: number;
	volume24hr?: number;
	clobTokenIds?: string | string[];
	outcomes?: string | string[];
	outcomePrices?: string | string[];
}

export interface GammaEvent {
	id?: string | number;
	slug?: string;
	title?: string;
	description?: string;
	endDate?: string;
	active?: boolean;
	closed?: boolean;
	negRisk?: boolean;
	negRiskAugmented?: boolean;
	tags?: Array<{ slug?: string; label?: string }>;
	markets?: GammaMarket[];
	volume?: number;
	volume24hr?: number;
}

export interface ParsedBinaryMilestone {
	eventId: string;
	eventSlug: string;
	eventTitle: string;
	conditionId: string;
	question: string;
	description: string;
	yesTokenId: string;
	noTokenId: string;
	endDateIso: string;
	endDateMs: number;
	targetDateIso: string;
	targetDateMs: number;
	polarityNegated: boolean;
	subjectTokens: string[];
	volume: number;
}

export interface ParsedNegRiskBucket {
	conditionId: string;
	question: string;
	groupItemTitle: string;
	description: string;
	yesTokenId: string;
	noTokenId: string;
	endDateIso: string;
	endDateMs: number;
	bucketEndMs: number | null;
	bucketEndIso: string | null;
	isOtherOrCatchAll: boolean;
	volume: number;
}

export interface ParsedNegRiskEvent {
	eventId: string;
	eventSlug: string;
	eventTitle: string;
	description: string;
	taxonomy: "COMPLETE_PARTITION" | "INCOMPLETE_AUGMENTED" | "AMBIGUOUS_CLAUSE";
	taxonomyReason: string;
	endDateIso: string;
	endDateMs: number;
	volume: number;
	subjectTokens: string[];
	buckets: ParsedNegRiskBucket[];
	isDateLadder: boolean;
}

export interface CrossEventCandidate {
	pairId: string;
	status: "CLEAN" | "CLAUSE_MISMATCH";
	mismatchReasons: string[];
	binary: {
		eventSlug: string;
		eventTitle: string;
		conditionId: string;
		question: string;
		yesTokenId: string;
		noTokenId: string;
		polarityNegated: boolean;
		targetDateIso: string;
		endDateIso: string;
		volume: number;
	};
	negRisk: {
		eventSlug: string;
		eventTitle: string;
		taxonomy: string;
		bucketCountTotal: number;
		coveredBuckets: Array<{
			conditionId: string;
			groupItemTitle: string;
			yesTokenId: string;
			noTokenId: string;
			bucketEndIso: string | null;
		}>;
	};
	sharedTokens: string[];
	jaccard: number;
	daysToExpiry: number;
}

export interface ParityQuoteMetrics {
	shares: number;
	dirATakerNet: number | null;
	dirABidBidGross: number | null;
	dirAHybridNet: number | null;
	dirATakerAprPct: number | null;
	dirABidBidAprPct: number | null;
	dirBTakerNet: number | null;
	dirBBidBidGross: number | null;
	dirBHybridNet: number | null;
	dirBTakerAprNoConvPct: number | null;
	dirBTakerAprWithConvPct: number | null;
	dirBBidBidAprWithConvPct: number | null;
	feesDirATaker: number;
	feesDirBTaker: number;
}

const SPORTS_TAGS = new Set([
	"sports",
	"nba",
	"nfl",
	"nhl",
	"mlb",
	"ncaa",
	"cfb",
	"cbb",
	"soccer",
	"football",
	"epl",
	"ucl",
	"laliga",
	"serie-a",
	"bundesliga",
	"mls",
	"tennis",
	"atp",
	"wta",
	"itf",
	"mma",
	"ufc",
	"boxing",
	"golf",
	"pga",
	"cricket",
	"f1",
	"formula-1",
	"esports",
	"cs2",
	"csgo",
	"dota-2",
	"lol",
	"valorant",
	"league-of-legends",
	"basketball",
	"hockey",
	"baseball",
]);

const ETHICS_BLOCK_RE =
	/\b(ceasefire|military strike|airstrike|invade|invasion|bomb\b|missile|nuclear weapon|war with|assassinat|coup\b|fda\b|approval.*drug|phase [23] trial|merger|acquire|acquisition|takeover|buyout|ceo (step|resign|fire|leave|out|named)|indict|indictment|arrested|criminal charge|guilty|scotus|supreme court (rule|ruling|decision|overturn)|bachelor|bachelorette|survivor\b|big brother|love island|american idol|masked singer|rupaul|reality tv|grammy winner pre|oscars? leaked|pre-taped|spoiler|iran|israel|ukraine|russia|gaza|hamas|hezbollah|taiwan invasion|north korea)\b/i;

const AMBIGUOUS_CLAUSE_RE =
	/\b(multiple winners?|more than one winner|both resolve|tie-?break|dead heat|50\/50|split payout|split evenly|if two or more)\b/i;

const MONTHS: Record<string, number> = {
	jan: 0,
	january: 0,
	feb: 1,
	february: 1,
	mar: 2,
	march: 2,
	apr: 3,
	april: 3,
	may: 4,
	jun: 5,
	june: 5,
	jul: 6,
	july: 6,
	aug: 7,
	august: 7,
	sep: 8,
	sept: 8,
	september: 8,
	oct: 9,
	october: 9,
	nov: 10,
	november: 10,
	dec: 11,
	december: 11,
};

const STOPWORDS = new Set([
	"will",
	"the",
	"be",
	"by",
	"in",
	"on",
	"at",
	"of",
	"to",
	"a",
	"an",
	"or",
	"and",
	"for",
	"there",
	"no",
	"not",
	"before",
	"after",
	"when",
	"what",
	"which",
	"who",
	"end",
	"et",
	"utc",
	"est",
	"pm",
	"am",
	"11",
	"59",
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
	"jan",
	"feb",
	"mar",
	"apr",
	"jun",
	"jul",
	"aug",
	"sep",
	"sept",
	"oct",
	"nov",
	"dec",
	"2025",
	"2026",
	"2027",
	"2028",
	"2029",
	"2030",
]);

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function parseJsonArray<T = string>(v: unknown): T[] {
	if (Array.isArray(v)) return v as T[];
	if (typeof v === "string") {
		try {
			const p: unknown = JSON.parse(v);
			return Array.isArray(p) ? (p as T[]) : [];
		} catch {
			return [];
		}
	}
	return [];
}

/** Exact Polymarket live taker fee in USDC, rounded to 5 dp. Makers pay $0. */
export function computeTakerFee(
	shares: number,
	price: number,
	fd?: FeeDescriptor | null,
): number {
	if (
		!Number.isFinite(shares) ||
		!Number.isFinite(price) ||
		!fd?.r ||
		!Number.isFinite(fd.r) ||
		fd.r <= 0 ||
		shares <= 0 ||
		price <= 0 ||
		price >= 1
	) {
		return 0;
	}
	// Guard sentinel rates if misread from legacy endpoint.
	if (fd.r >= 10) return Number.NaN;
	const exp = fd.e ?? 1;
	const raw = shares * fd.r * (price * (1 - price)) ** exp;
	return Math.round(raw * 100_000) / 100_000;
}

/** Conservatively snap passive order prices to live tick size (BUY floor, SELL ceil). */
export function snapToTick(
	price: number,
	tickSize: number,
	side: "BUY" | "SELL",
): number {
	const t = tickSize > 0 && Number.isFinite(tickSize) ? tickSize : 0.01;
	const inv = Math.round(1 / t);
	const scaled = price * inv;
	const snapped =
		side === "BUY" ? Math.floor(scaled + 1e-9) : Math.ceil(scaled - 1e-9);
	const clamped = Math.min(inv - 1, Math.max(1, snapped));
	return Math.round((clamped / inv) * 10_000) / 10_000;
}

export function walkBookVwap(
	levels: BookLevel[],
	targetShares: number,
): number | null {
	if (targetShares <= 0 || levels.length === 0) return null;
	let rem = targetShares;
	let cost = 0;
	for (const l of levels) {
		if (l.size <= 0 || !Number.isFinite(l.price)) continue;
		const take = Math.min(rem, l.size);
		cost += take * l.price;
		rem -= take;
		if (rem <= 1e-9) return cost / targetShares;
	}
	return null;
}

export function sortedQuantile(xs: number[], q: number): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const idx = Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)));
	return s[idx] ?? 0;
}

export function isSportsEvent(ev: GammaEvent): boolean {
	const slug = String(ev.slug ?? "").toLowerCase();
	const title = String(ev.title ?? "").toLowerCase();
	const tags = (ev.tags ?? []).map((t) =>
		String(t.slug ?? t.label ?? "").toLowerCase(),
	);
	if (tags.some((t) => SPORTS_TAGS.has(t))) return true;
	if (
		/^(nba|nfl|nhl|mlb|cfb|cbb|epl|ucl|atp|wta|itf|cs2|dota|lol|val|ufc|mma|f1|efl|lal|ser|bun)-/.test(
			slug,
		)
	) {
		return true;
	}
	if (
		/\b(super bowl|stanley cup|world series|nba finals|premier league|champions league|la liga|serie a|bundesliga)\b/i.test(
			title,
		)
	) {
		return true;
	}
	return false;
}

export function isEthicsBlocked(text: string): boolean {
	return ETHICS_BLOCK_RE.test(text);
}

export function parseDateFromText(
	text: string,
	fallbackYear = 2026,
	refNowMs?: number,
): { iso: string; ms: number } | null {
	// Pattern 1: "December 31, 2026" or "Dec 31 2026" or "Jan 15"
	const m1 = text.match(
		/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(202\d))?\b/i,
	);
	if (m1?.[1] && m1[2]) {
		const mon = MONTHS[m1[1].toLowerCase()];
		const day = Number(m1[2]);
		let yr = m1[3] ? Number(m1[3]) : fallbackYear;
		if (mon !== undefined && day >= 1 && day <= 31) {
			let dt = new Date(Date.UTC(yr, mon, day, 23, 59, 59));
			// If year was omitted and the parsed date is >45 days in the past relative to refNowMs, roll forward 1 year (e.g., Dec 2026 -> "January 15" means Jan 2027).
			if (
				!m1[3] &&
				refNowMs !== undefined &&
				dt.getTime() < refNowMs - 45 * 86_400_000
			) {
				yr += 1;
				dt = new Date(Date.UTC(yr, mon, day, 23, 59, 59));
			}
			return { iso: dt.toISOString().slice(0, 10), ms: dt.getTime() };
		}
	}
	// Pattern 2: "end of December 2026" or "December 2026"
	const m2 = text.match(
		/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(202\d)\b/i,
	);
	if (m2?.[1] && m2[2]) {
		const mon = MONTHS[m2[1].toLowerCase()];
		const yr = Number(m2[2]);
		if (mon !== undefined) {
			const dt = new Date(Date.UTC(yr, mon + 1, 0, 23, 59, 59));
			return { iso: dt.toISOString().slice(0, 10), ms: dt.getTime() };
		}
	}
	// Pattern 3: Q1..Q4 2026/2027
	const m3 = text.match(/\bQ([1-4])\s*(202\d)\b/i);
	if (m3?.[1] && m3[2]) {
		const q = Number(m3[1]);
		const yr = Number(m3[2]);
		const dt = new Date(Date.UTC(yr, q * 3, 0, 23, 59, 59));
		return { iso: dt.toISOString().slice(0, 10), ms: dt.getTime() };
	}
	// Pattern 4: ISO YYYY-MM-DD
	const m4 = text.match(/\b(202\d)-(\d{2})-(\d{2})\b/);
	if (m4?.[1] && m4[2] && m4[3]) {
		const dt = new Date(`${m4[1]}-${m4[2]}-${m4[3]}T23:59:59Z`);
		if (Number.isFinite(dt.getTime())) {
			return { iso: dt.toISOString().slice(0, 10), ms: dt.getTime() };
		}
	}
	return null;
}

export function extractSubjectTokens(text: string): string[] {
	const cleaned = text
		.toLowerCase()
		.replace(/\b(\d+(?:\.\d+)?)\+/g, "$1")
		.replace(/[^a-z0-9.\s]+/g, " ");
	const out = new Set<string>();
	for (const tok of cleaned.split(/\s+/)) {
		if (tok.length < 2) continue;
		if (STOPWORDS.has(tok)) continue;
		if (/^\d{1,2}$/.test(tok)) continue;
		if (
			tok === "released" ||
			tok === "release" ||
			tok === "launched" ||
			tok === "launch"
		) {
			out.add("release");
			continue;
		}
		if (tok === "models") {
			out.add("model");
			continue;
		}
		out.add(tok);
	}
	return [...out].sort();
}

export function classifyNegRiskTaxonomy(ev: GammaEvent): {
	taxonomy: "COMPLETE_PARTITION" | "INCOMPLETE_AUGMENTED" | "AMBIGUOUS_CLAUSE";
	reason: string;
} {
	const activeMarkets = (ev.markets ?? []).filter(
		(m) => m.active !== false && m.closed !== true,
	);
	const allDesc = `${ev.description ?? ""} ${activeMarkets
		.map((m) => m.description ?? "")
		.join(" ")}`;
	if (AMBIGUOUS_CLAUSE_RE.test(allDesc)) {
		return {
			taxonomy: "AMBIGUOUS_CLAUSE",
			reason: "multi-winner/tie/split clause detected in description",
		};
	}
	if (ev.negRiskAugmented === true) {
		return {
			taxonomy: "INCOMPLETE_AUGMENTED",
			reason: "gamma negRiskAugmented=true",
		};
	}
	const titles = activeMarkets.map((m) =>
		String(m.groupItemTitle ?? m.question ?? "").toLowerCase(),
	);
	const hasCatchAll = titles.some((t) =>
		/\b(other|none of the above|never|no release|after\s+\w+|later|not in|none)\b/.test(
			t,
		),
	);
	if (!hasCatchAll && activeMarkets.length >= 3) {
		return {
			taxonomy: "INCOMPLETE_AUGMENTED",
			reason: "no explicit other/never/after catch-all bucket",
		};
	}
	return {
		taxonomy: "COMPLETE_PARTITION",
		reason:
			"negRiskAugmented=false with catch-all bucket and unambiguous clause",
	};
}

function extractDomains(desc: string): string[] {
	const matches = desc.match(/https?:\/\/([a-z0-9.-]+)/gi) ?? [];
	return [
		...new Set(
			matches.map((m) => m.replace(/^https?:\/\//i, "").toLowerCase()),
		),
	].sort();
}

function extractTimezoneTokens(desc: string): string[] {
	const matches = desc.match(/\b(UTC|ET|EST|EDT|PT|PST|PDT|GMT)\b/gi) ?? [];
	return [...new Set(matches.map((m) => m.toUpperCase()))].sort();
}

export function auditClauseEquivalence(
	bin: ParsedBinaryMilestone,
	nr: ParsedNegRiskEvent,
	covered: ParsedNegRiskBucket[],
): { status: "CLEAN" | "CLAUSE_MISMATCH"; reasons: string[] } {
	const reasons: string[] = [];
	const nrDesc = `${nr.description} ${covered.map((b) => b.description).join(" ")}`;
	if (
		AMBIGUOUS_CLAUSE_RE.test(bin.description) ||
		AMBIGUOUS_CLAUSE_RE.test(nrDesc)
	) {
		reasons.push("ambiguous multi-winner/tie/split wording");
	}
	if (nr.taxonomy === "AMBIGUOUS_CLAUSE") {
		reasons.push("negrisk event taxonomy AMBIGUOUS_CLAUSE");
	}
	// Timezone/cutoff consistency check when both specify TZ
	const binTz = extractTimezoneTokens(bin.description);
	const nrTz = extractTimezoneTokens(nrDesc);
	if (
		binTz.length > 0 &&
		nrTz.length > 0 &&
		!binTz.some((t) => nrTz.includes(t))
	) {
		reasons.push(
			`timezone mismatch bin=${binTz.join(",")} nr=${nrTz.join(",")}`,
		);
	}
	// Resolution source URL domain overlap when both cite explicit URLs
	const binDoms = extractDomains(bin.description);
	const nrDoms = extractDomains(nrDesc);
	if (
		binDoms.length > 0 &&
		nrDoms.length > 0 &&
		!binDoms.some((d) => nrDoms.includes(d))
	) {
		reasons.push(
			`source domain mismatch bin=${binDoms.join(",")} nr=${nrDoms.join(",")}`,
		);
	}
	// Check binary negation vs polarity clarity: if binary says "no ... by" polarityNegated=true
	// Make sure covered NegRisk buckets have valid non-null dates <= targetDateMs (+1 day tolerance for TZ)
	const maxCoveredMs = Math.max(
		...covered.map((b) => b.bucketEndMs ?? Number.NEGATIVE_INFINITY),
	);
	if (!Number.isFinite(maxCoveredMs)) {
		reasons.push("missing parsed bucket end date");
	} else if (Math.abs(maxCoveredMs - bin.targetDateMs) > 2 * 86_400_000) {
		reasons.push(
			`target date gap >2d (bin=${bin.targetDateIso}, nrMax=${new Date(maxCoveredMs).toISOString().slice(0, 10)})`,
		);
	}
	return {
		status: reasons.length === 0 ? "CLEAN" : "CLAUSE_MISMATCH",
		reasons,
	};
}

export function matchBinaryToNegRisk(
	binaries: ParsedBinaryMilestone[],
	negRisks: ParsedNegRiskEvent[],
	nowMs = Date.now(),
): CrossEventCandidate[] {
	const candidates: CrossEventCandidate[] = [];
	const dateLadders = negRisks.filter((nr) => nr.isDateLadder);

	for (const bin of binaries) {
		const binSet = new Set(bin.subjectTokens);
		if (binSet.size < 2) continue;

		for (const nr of dateLadders) {
			if (nr.eventId === bin.eventId) continue;
			const nrSet = new Set(nr.subjectTokens);
			const shared = bin.subjectTokens.filter((t) => nrSet.has(t));
			if (shared.length < 2) continue;
			const union = binSet.size + nrSet.size - shared.length;
			const jaccard = union > 0 ? shared.length / union : 0;
			const hasVersionMatch = shared.some((t) => /\d+\.\d+/.test(t));
			if (
				jaccard < 0.45 &&
				!(hasVersionMatch && shared.length >= 2 && jaccard >= 0.3)
			) {
				continue;
			}
			// Buckets whose date <= binary targetDate (+36h TZ tolerance)
			const dated = nr.buckets.filter(
				(b) => !b.isOtherOrCatchAll && b.bucketEndMs !== null,
			);
			const covered = dated.filter(
				(b) =>
					(b.bucketEndMs ?? Number.POSITIVE_INFINITY) <=
					bin.targetDateMs + 36 * 3_600_000,
			);
			if (covered.length === 0 || covered.length >= nr.buckets.length) continue;

			const audit = auditClauseEquivalence(bin, nr, covered);
			const daysToExpiry = Math.max(
				0.25,
				(Math.min(bin.endDateMs, nr.endDateMs) - nowMs) / 86_400_000,
			);
			candidates.push({
				pairId: `${bin.eventSlug}__vs__${nr.eventSlug}__k${covered.length}`,
				status: audit.status,
				mismatchReasons: audit.reasons,
				binary: {
					eventSlug: bin.eventSlug,
					eventTitle: bin.eventTitle,
					conditionId: bin.conditionId,
					question: bin.question,
					yesTokenId: bin.yesTokenId,
					noTokenId: bin.noTokenId,
					polarityNegated: bin.polarityNegated,
					targetDateIso: bin.targetDateIso,
					endDateIso: bin.endDateIso,
					volume: bin.volume,
				},
				negRisk: {
					eventSlug: nr.eventSlug,
					eventTitle: nr.eventTitle,
					taxonomy: nr.taxonomy,
					bucketCountTotal: nr.buckets.length,
					coveredBuckets: covered.map((b) => ({
						conditionId: b.conditionId,
						groupItemTitle: b.groupItemTitle,
						yesTokenId: b.yesTokenId,
						noTokenId: b.noTokenId,
						bucketEndIso: b.bucketEndIso,
					})),
				},
				sharedTokens: shared,
				jaccard,
				daysToExpiry,
			});
		}
	}

	candidates.sort(
		(a, b) =>
			(a.status === "CLEAN" ? 0 : 1) - (b.status === "CLEAN" ? 0 : 1) ||
			b.jaccard - a.jaccard ||
			b.binary.volume - a.binary.volume,
	);
	return candidates;
}

/**
 * Compute exact Direction A and Direction B parity metrics at `shares` from live YES/NO L2 books.
 * Direction A (NO conversion needed, $1 locked payoff):
 *   Buy complementary event-occurs-false leg (`binNo` if positive binary, `binYes` if negated binary)
 *   + Buy all `YES` legs for covered NegRisk buckets `1..k`.
 * Direction B ($k payoff; $1 locked after $0 CONVERSION of k NO legs):
 *   Buy complementary event-occurs-true leg (`binYes` if positive binary, `binNo` if negated binary)
 *   + Buy all `NO` legs for covered NegRisk buckets `1..k`.
 */
export function computeParityMetrics(params: {
	shares: number;
	daysToExpiry: number;
	polarityNegated: boolean;
	binYesBook: NormalizedBook;
	binNoBook: NormalizedBook;
	binFd: FeeDescriptor | null;
	nrYesBooks: NormalizedBook[];
	nrNoBooks: NormalizedBook[];
	nrFds: Array<FeeDescriptor | null>;
}): ParityQuoteMetrics {
	const { shares, daysToExpiry, polarityNegated } = params;
	const k = params.nrYesBooks.length;
	const dirABinBook = polarityNegated ? params.binYesBook : params.binNoBook;
	const dirBBinBook = polarityNegated ? params.binNoBook : params.binYesBook;
	const dirABooks = [dirABinBook, ...params.nrYesBooks];
	const dirBBooks = [dirBBinBook, ...params.nrNoBooks];
	const fds = [params.binFd, ...params.nrFds];

	const calcDir = (books: NormalizedBook[], payoff: number) => {
		const asks = books.map((b) => walkBookVwap(b.asks, shares));
		const bids = books.map((b) =>
			b.bestBid !== null ? snapToTick(b.bestBid, b.tickSize, "BUY") : null,
		);
		const spreads = books.map((b) => b.spread ?? 0);

		let takerNet: number | null = null;
		let totalFee = 0;
		if (asks.every((a): a is number => a !== null)) {
			let cost = 0;
			let feeBad = false;
			for (let i = 0; i < asks.length; i++) {
				const a = asks[i] as number;
				cost += a;
				const f = computeTakerFee(1, a, fds[i]);
				if (!Number.isFinite(f)) feeBad = true;
				else totalFee += f;
			}
			if (!feeBad) takerNet = payoff - cost - totalFee;
		}

		let bidBidGross: number | null = null;
		if (bids.every((b): b is number => b !== null)) {
			const cost = (bids as number[]).reduce((s, v) => s + v, 0);
			bidBidGross = payoff - cost;
		}

		// Hybrid: rest passive ($0 fee) on widest-spread leg, cross remaining legs at live ask with exact fd fee.
		let hybridNet: number | null = null;
		if (
			bids.every((b): b is number => b !== null) &&
			asks.every((a): a is number => a !== null)
		) {
			let wideIdx = 0;
			for (let i = 1; i < spreads.length; i++) {
				if ((spreads[i] ?? 0) > (spreads[wideIdx] ?? 0)) wideIdx = i;
			}
			let cost = 0;
			let fee = 0;
			let feeBad = false;
			for (let i = 0; i < books.length; i++) {
				if (i === wideIdx) {
					cost += bids[i] as number;
				} else {
					const a = asks[i] as number;
					cost += a;
					const f = computeTakerFee(1, a, fds[i]);
					if (!Number.isFinite(f)) feeBad = true;
					else fee += f;
				}
			}
			if (!feeBad) hybridNet = payoff - cost - fee;
		}

		return { takerNet, bidBidGross, hybridNet, totalFee };
	};

	const a = calcDir(dirABooks, 1);
	const b = calcDir(dirBBooks, k);
	const apr = (net: number | null, capital: number) =>
		net === null || capital <= 0 || daysToExpiry <= 0
			? null
			: (net / capital) * (365 / daysToExpiry) * 100;

	return {
		shares,
		dirATakerNet: a.takerNet,
		dirABidBidGross: a.bidBidGross,
		dirAHybridNet: a.hybridNet,
		dirATakerAprPct: apr(a.takerNet, 1),
		dirABidBidAprPct: apr(a.bidBidGross, 1),
		dirBTakerNet: b.takerNet,
		dirBBidBidGross: b.bidBidGross,
		dirBHybridNet: b.hybridNet,
		dirBTakerAprNoConvPct: apr(b.takerNet, k),
		dirBTakerAprWithConvPct: apr(b.takerNet, 1),
		dirBBidBidAprWithConvPct: apr(b.bidBidGross, 1),
		feesDirATaker: a.totalFee,
		feesDirBTaker: b.totalFee,
	};
}

class HostLimiter {
	private active = 0;
	private lastStart = 0;
	private queue: Array<() => void> = [];
	constructor(
		private readonly maxConcurrent = 2,
		private readonly minSpacingMs = 150,
	) {}
	async run<T>(fn: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			const now = Date.now();
			const scheduled = Math.max(now, this.lastStart + this.minSpacingMs);
			this.lastStart = scheduled;
			if (scheduled > now) await sleep(scheduled - now);
			return await fn();
		} finally {
			this.release();
		}
	}
	private acquire(): Promise<void> {
		if (this.active < this.maxConcurrent) {
			this.active += 1;
			return Promise.resolve();
		}
		return new Promise((r) => this.queue.push(r));
	}
	private release(): void {
		const nxt = this.queue.shift();
		if (nxt) nxt();
		else this.active -= 1;
	}
}

const limiters = new Map<string, HostLimiter>();
function getLimiter(url: string): HostLimiter {
	const host = new URL(url).host;
	let lim = limiters.get(host);
	if (!lim) {
		lim = new HostLimiter(2, host.includes("clob") ? 130 : 160);
		limiters.set(host, lim);
	}
	return lim;
}

async function fetchJsonCached<T>(
	url: string,
	ns: string,
	cacheDir: string,
	ttlMs: number,
	bypassCache = false,
): Promise<T> {
	const hash = createHash("sha256").update(url).digest("hex").slice(0, 24);
	const file = join(cacheDir, ns, `${hash}.json`);
	if (!bypassCache && existsSync(file)) {
		try {
			const p = JSON.parse(readFileSync(file, "utf8")) as {
				fetchedAt: number;
				data: T;
			};
			if (
				p &&
				typeof p.fetchedAt === "number" &&
				Date.now() - p.fetchedAt < ttlMs
			) {
				return p.data;
			}
		} catch {
			// Ignore corrupt cache.
		}
	}
	const lim = getLimiter(url);
	let lastErr: unknown;
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			const data = await lim.run(async () => {
				const ctrl = new AbortController();
				const t = setTimeout(() => ctrl.abort(), 15_000);
				try {
					const res = await fetch(url, {
						signal: ctrl.signal,
						headers: { Accept: "application/json" },
					});
					if (res.status === 429 || res.status >= 500) {
						await res.body?.cancel().catch(() => {});
						throw new Error(`HTTP ${res.status}`);
					}
					if (!res.ok) {
						const err = new Error(`HTTP ${res.status} ${url}`);
						(err as { fatal?: boolean }).fatal = true;
						throw err;
					}
					return (await res.json()) as T;
				} finally {
					clearTimeout(t);
				}
			});
			if (!bypassCache) {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), data }));
			}
			return data;
		} catch (err) {
			lastErr = err;
			if ((err as { fatal?: boolean }).fatal) break;
			await sleep(1000 * 2 ** attempt);
		}
	}
	throw lastErr;
}

async function fetchActiveEvents(
	maxEvents: number,
	cacheDir: string,
): Promise<GammaEvent[]> {
	const out: GammaEvent[] = [];
	let offset = 0;
	while (out.length < maxEvents) {
		const url = `https://gamma-api.polymarket.com/events?active=true&closed=false&limit=100&offset=${offset}&order=volume&ascending=false`;
		const batch = await fetchJsonCached<GammaEvent[]>(
			url,
			"gamma_active",
			cacheDir,
			900_000,
		);
		if (!Array.isArray(batch) || batch.length === 0) break;
		out.push(...batch);
		if (batch.length < 100) break;
		offset += 100;
	}
	return out;
}

async function fetchClobMarket(
	cid: string,
	cacheDir: string,
): Promise<ClobMarketInfo | null> {
	try {
		return await fetchJsonCached<ClobMarketInfo>(
			`https://clob.polymarket.com/clob-markets/${cid}`,
			"clob_markets",
			cacheDir,
			3_600_000,
		);
	} catch {
		return null;
	}
}

async function fetchBook(
	tokenId: string,
	tickSize: number,
	cacheDir: string,
): Promise<NormalizedBook | null> {
	try {
		const raw = await fetchJsonCached<{
			market?: string;
			asset_id?: string;
			timestamp?: string;
			tick_size?: string;
			bids?: Array<{ price: string; size: string }>;
			asks?: Array<{ price: string; size: string }>;
		}>(
			`https://clob.polymarket.com/book?token_id=${tokenId}`,
			"clob_books",
			cacheDir,
			60_000,
			true,
		);
		const bids = (raw.bids ?? [])
			.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
			.filter(
				(l) =>
					Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0,
			)
			.sort((a, b) => b.price - a.price);
		const asks = (raw.asks ?? [])
			.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
			.filter(
				(l) =>
					Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0,
			)
			.sort((a, b) => a.price - b.price);
		const bestBid = bids[0]?.price ?? null;
		const bestAsk = asks[0]?.price ?? null;
		const ts = Number(raw.tick_size);
		return {
			tokenId: raw.asset_id ?? tokenId,
			conditionId: raw.market ?? "",
			bids,
			asks,
			bestBid,
			bestAsk,
			spread: bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null,
			tickSize: Number.isFinite(ts) && ts > 0 ? ts : tickSize,
			tsMs: Number(raw.timestamp) || Date.now(),
		};
	} catch {
		return null;
	}
}

async function runCensus(maxEvents: number, outPath: string, cacheDir: string) {
	console.log(`[matcher] Fetching up to ${maxEvents} active Gamma events...`);
	const rawEvents = await fetchActiveEvents(maxEvents, cacheDir);
	const nowMs = Date.now();
	let skippedSports = 0;
	let skippedEthics = 0;
	const binaries: ParsedBinaryMilestone[] = [];
	const negRisks: ParsedNegRiskEvent[] = [];
	let nonNrLadders = 0;

	for (const ev of rawEvents) {
		if (isSportsEvent(ev)) {
			skippedSports += 1;
			continue;
		}
		const txt = `${ev.title ?? ""} ${ev.slug ?? ""} ${ev.description ?? ""}`;
		if (isEthicsBlocked(txt)) {
			skippedEthics += 1;
			continue;
		}
		const active = (ev.markets ?? []).filter(
			(m) =>
				m.active !== false && m.closed !== true && m.enableOrderBook !== false,
		);
		if (active.length === 0) continue;

		if (ev.negRisk === true && active.length >= 3) {
			const tax = classifyNegRiskTaxonomy(ev);
			const buckets: ParsedNegRiskBucket[] = [];
			let datedBuckets = 0;
			for (const m of active) {
				const toks = parseJsonArray<string>(m.clobTokenIds);
				if (toks.length < 2 || !m.conditionId) continue;
				const label = String(m.groupItemTitle ?? m.question ?? "");
				const isOther =
					/\b(other|none of the above|never|no release|after\s+\w+|later|none)\b/i.test(
						label,
					);
				const parsedDate = isOther
					? null
					: parseDateFromText(label, new Date(nowMs).getUTCFullYear(), nowMs);
				if (parsedDate) datedBuckets += 1;
				buckets.push({
					conditionId: m.conditionId,
					question: String(m.question ?? ""),
					groupItemTitle: label,
					description: String(m.description ?? ""),
					yesTokenId: toks[0] as string,
					noTokenId: toks[1] as string,
					endDateIso: String(m.endDate ?? ev.endDate ?? ""),
					endDateMs:
						Date.parse(String(m.endDate ?? ev.endDate ?? "")) ||
						nowMs + 30 * 86_400_000,
					bucketEndMs: parsedDate?.ms ?? null,
					bucketEndIso: parsedDate?.iso ?? null,
					isOtherOrCatchAll: isOther,
					volume: Number(m.volumeNum ?? m.volume ?? 0) || 0,
				});
			}
			if (buckets.length >= 3) {
				negRisks.push({
					eventId: String(ev.id ?? ev.slug),
					eventSlug: String(ev.slug ?? ""),
					eventTitle: String(ev.title ?? ""),
					description: String(ev.description ?? ""),
					taxonomy: tax.taxonomy,
					taxonomyReason: tax.reason,
					endDateIso: String(ev.endDate ?? ""),
					endDateMs:
						Date.parse(String(ev.endDate ?? "")) || nowMs + 30 * 86_400_000,
					volume: Number(ev.volume ?? 0) || 0,
					subjectTokens: extractSubjectTokens(
						`${ev.title ?? ""} ${String(ev.slug ?? "").replace(/-/g, " ")}`,
					),
					buckets,
					isDateLadder: datedBuckets >= 2,
				});
			}
		} else if (ev.negRisk !== true) {
			if (active.length >= 2) nonNrLadders += 1;
			// Polymarket hosts cumulative binary milestones ("released by...?") inside multi-market non-NegRisk events as well as 1-market events.
			for (const m of active) {
				if (!m?.conditionId) continue;
				const toks = parseJsonArray<string>(m.clobTokenIds);
				if (toks.length < 2) continue;
				const q = String(m.question ?? ev.title ?? "");
				const label = String(m.groupItemTitle ?? "");
				const target =
					parseDateFromText(label, new Date(nowMs).getUTCFullYear(), nowMs) ??
					parseDateFromText(q, new Date(nowMs).getUTCFullYear(), nowMs) ??
					parseDateFromText(
						String(m.endDate ?? ev.endDate ?? ""),
						new Date(nowMs).getUTCFullYear(),
						nowMs,
					);
				if (!target) continue;
				const polarityNegated =
					/\b(no\s+next|will there be no|not\s+release|fail to|won't|will not)\b/i.test(
						q,
					);
				binaries.push({
					eventId: String(ev.id ?? ev.slug),
					eventSlug: String(ev.slug ?? ""),
					eventTitle: String(ev.title ?? ""),
					conditionId: m.conditionId,
					question: q,
					description: String(m.description ?? ev.description ?? ""),
					yesTokenId: toks[0] as string,
					noTokenId: toks[1] as string,
					endDateIso: String(m.endDate ?? ev.endDate ?? ""),
					endDateMs:
						Date.parse(String(m.endDate ?? ev.endDate ?? "")) || target.ms,
					targetDateIso: target.iso,
					targetDateMs: target.ms,
					polarityNegated,
					subjectTokens: extractSubjectTokens(
						`${ev.title ?? ""} ${String(ev.slug ?? "")
							.replace(/-/g, " ")
							.replace(/ptptpt/g, "")}`,
					),
					volume: Number(m.volumeNum ?? m.volume ?? ev.volume ?? 0) || 0,
				});
			}
		}
	}

	const rawCandidates = matchBinaryToNegRisk(binaries, negRisks, nowMs);
	const cleanCandidates = rawCandidates.filter((c) => c.status === "CLEAN");
	const mismatchCandidates = rawCandidates.filter(
		(c) => c.status === "CLAUSE_MISMATCH",
	);

	// Live L2 order book & fd audit on CLEAN candidates (cap at top 25)
	const auditedPairs: Array<{
		candidate: CrossEventCandidate;
		metrics: ParityQuoteMetrics[];
		binFd: FeeDescriptor | null;
		binTickSize: number;
		nrFds: Array<FeeDescriptor | null>;
		nrTickSizes: number[];
	}> = [];

	for (const c of cleanCandidates.slice(0, 25)) {
		const binInfo = await fetchClobMarket(c.binary.conditionId, cacheDir);
		const binTick = binInfo?.mts ?? 0.01;
		const binYesBook = await fetchBook(c.binary.yesTokenId, binTick, cacheDir);
		const binNoBook = await fetchBook(c.binary.noTokenId, binTick, cacheDir);
		if (!binYesBook || !binNoBook) continue;

		const nrYesBooks: NormalizedBook[] = [];
		const nrNoBooks: NormalizedBook[] = [];
		const nrFds: Array<FeeDescriptor | null> = [];
		const nrTickSizes: number[] = [];
		let ok = true;
		for (const b of c.negRisk.coveredBuckets) {
			const info = await fetchClobMarket(b.conditionId, cacheDir);
			const t = info?.mts ?? 0.01;
			const yb = await fetchBook(b.yesTokenId, t, cacheDir);
			const nb = await fetchBook(b.noTokenId, t, cacheDir);
			if (!yb || !nb) {
				ok = false;
				break;
			}
			nrYesBooks.push(yb);
			nrNoBooks.push(nb);
			nrFds.push(info?.fd ?? null);
			nrTickSizes.push(info?.mts ?? yb.tickSize ?? 0.01);
		}
		if (!ok) continue;

		const metrics = [10, 25, 50].map((shares) =>
			computeParityMetrics({
				shares,
				daysToExpiry: c.daysToExpiry,
				polarityNegated: c.binary.polarityNegated,
				binYesBook,
				binNoBook,
				binFd: binInfo?.fd ?? null,
				nrYesBooks,
				nrNoBooks,
				nrFds,
			}),
		);
		auditedPairs.push({
			candidate: c,
			metrics,
			binFd: binInfo?.fd ?? null,
			binTickSize: binInfo?.mts ?? binYesBook.tickSize ?? 0.01,
			nrFds,
			nrTickSizes,
		});
	}

	// Track 3: <=14d INCOMPLETE_AUGMENTED partial-NO upper bound
	const shortIncomplete = negRisks
		.filter((nr) => {
			const dte = (nr.endDateMs - nowMs) / 86_400_000;
			return nr.taxonomy === "INCOMPLETE_AUGMENTED" && dte > 0.25 && dte <= 14;
		})
		.sort((a, b) => b.volume - a.volume)
		.slice(0, 25);

	const track3Audits: Array<{
		eventSlug: string;
		eventTitle: string;
		daysToExpiry: number;
		legsChecked: number;
		sumCleanYesMid: number;
		sumCleanYesBid25: number | null;
		sumCleanYesBid50: number | null;
		sumNoAsk25: number | null;
		sumNoBid25: number | null;
		takerNetEdge25: number | null;
		passiveBidEdge25: number | null;
		aprTaker25Pct: number | null;
		feeDescriptorSample: FeeDescriptor | null;
	}> = [];

	for (const nr of shortIncomplete) {
		const dte = Math.max(0.25, (nr.endDateMs - nowMs) / 86_400_000);
		let sumMid = 0;
		let sumBid25 = 0;
		let sumBid50 = 0;
		let sumNoAsk25 = 0;
		let sumNoBid25 = 0;
		let sumFeeNo25 = 0;
		let ok25 = true;
		let ok50 = true;
		let okNo25 = true;
		let fdSample: FeeDescriptor | null = null;
		let legsChecked = 0;

		for (const b of nr.buckets.slice(0, 20)) {
			if (b.isOtherOrCatchAll) continue;
			const info = await fetchClobMarket(b.conditionId, cacheDir);
			const fd = info?.fd ?? null;
			if (!fdSample && fd) fdSample = fd;
			const t = info?.mts ?? 0.01;
			const yb = await fetchBook(b.yesTokenId, t, cacheDir);
			const nb = await fetchBook(b.noTokenId, t, cacheDir);
			if (!yb || !nb || yb.bestBid === null || yb.bestAsk === null) continue;
			if (yb.spread !== null && yb.spread > 0.15) continue;
			legsChecked += 1;
			sumMid += (yb.bestBid + yb.bestAsk) / 2;
			const b25 = walkBookVwap(yb.bids, 25);
			const b50 = walkBookVwap(yb.bids, 50);
			if (b25 === null) ok25 = false;
			else sumBid25 += b25;
			if (b50 === null) ok50 = false;
			else sumBid50 += b50;
			const noA25 = walkBookVwap(nb.asks, 25);
			const noB25 =
				nb.bestBid !== null ? snapToTick(nb.bestBid, nb.tickSize, "BUY") : null;
			if (noA25 === null || noB25 === null) okNo25 = false;
			else {
				sumNoAsk25 += noA25;
				sumNoBid25 += noB25;
				const f = computeTakerFee(1, noA25, fd);
				if (Number.isFinite(f)) sumFeeNo25 += f;
				else okNo25 = false;
			}
		}
		if (legsChecked < 2) continue;
		const takerNet = okNo25 ? legsChecked - 1 - sumNoAsk25 - sumFeeNo25 : null;
		const passiveEdge = okNo25 ? legsChecked - 1 - sumNoBid25 : null;
		track3Audits.push({
			eventSlug: nr.eventSlug,
			eventTitle: nr.eventTitle,
			daysToExpiry: dte,
			legsChecked,
			sumCleanYesMid: sumMid,
			sumCleanYesBid25: ok25 ? sumBid25 : null,
			sumCleanYesBid50: ok50 ? sumBid50 : null,
			sumNoAsk25: okNo25 ? sumNoAsk25 : null,
			sumNoBid25: okNo25 ? sumNoBid25 : null,
			takerNetEdge25: takerNet,
			passiveBidEdge25: passiveEdge,
			aprTaker25Pct: takerNet !== null ? takerNet * (365 / dte) * 100 : null,
			feeDescriptorSample: fdSample,
		});
	}

	const summary = {
		generatedAt: new Date().toISOString(),
		eventsFetched: rawEvents.length,
		skippedSports,
		skippedEthics,
		negRiskCount: negRisks.length,
		negRiskTaxonomy: {
			COMPLETE_PARTITION: negRisks.filter(
				(x) => x.taxonomy === "COMPLETE_PARTITION",
			).length,
			INCOMPLETE_AUGMENTED: negRisks.filter(
				(x) => x.taxonomy === "INCOMPLETE_AUGMENTED",
			).length,
			AMBIGUOUS_CLAUSE: negRisks.filter(
				(x) => x.taxonomy === "AMBIGUOUS_CLAUSE",
			).length,
		},
		negRiskDateLadders: negRisks.filter((x) => x.isDateLadder).length,
		standaloneBinaries: binaries.length,
		nonNrLadders,
		crossEventCandidatesTotal: rawCandidates.length,
		crossEventClean: cleanCandidates.length,
		crossEventClauseMismatch: mismatchCandidates.length,
		crossEventAuditedLive: auditedPairs.length,
		track3ShortIncompleteScanned: shortIncomplete.length,
		track3AuditedLive: track3Audits.length,
		track3SumYesBidGt1At25: track3Audits.filter(
			(x) => (x.sumCleanYesBid25 ?? 0) > 1.0,
		).length,
		track3TakerPositiveAt25: track3Audits.filter(
			(x) => (x.takerNetEdge25 ?? -1) > 0,
		).length,
	};

	const result = {
		summary,
		auditedPairs,
		clauseMismatchSamples: mismatchCandidates.slice(0, 15),
		track3Audits: track3Audits.sort(
			(a, b) => (b.sumCleanYesBid25 ?? 0) - (a.sumCleanYesBid25 ?? 0),
		),
	};
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(result, null, 2));
	console.log(`[matcher] Census complete -> ${outPath}`);
	console.log(JSON.stringify(summary, null, 2));
	return result;
}

export type ShadowDirection = "dirA" | "dirB";
export type ShadowDirectionMode = "both" | ShadowDirection;

export interface ShadowBookState {
	bestBid: number | null;
	bestAsk: number | null;
	tickSize: number;
	bids: Map<number, number>;
	asks: Map<number, number>;
}

export interface ShadowFillLedgerEntry {
	totalShares: number;
	totalCost: number;
	fillCount: number;
}

interface ShadowCensusData {
	summary?: Record<string, unknown>;
	auditedPairs: Array<{
		candidate: CrossEventCandidate;
		metrics?: ParityQuoteMetrics[];
		binFd: FeeDescriptor | null;
		binTickSize?: number;
		nrFds: Array<FeeDescriptor | null>;
		nrTickSizes?: number[];
	}>;
	track3Audits?: Array<{
		eventSlug: string;
		sumCleanYesMid: number;
		daysToExpiry: number;
	}>;
}

/** Evaluate one parity direction (Dir A: YES NR / payoff 1; Dir B: NO NR / payoff k) using per-market tickSize. */
export function evaluatePairDirection(args: {
	candidate: CrossEventCandidate;
	direction: ShadowDirection;
	books: ReadonlyMap<string, ShadowBookState>;
	binFd: FeeDescriptor | null;
	nrFds: ReadonlyArray<FeeDescriptor | null>;
}): {
	valid: boolean;
	payoff: number;
	sumBid: number;
	edgeBidBid: number;
	binTokenId: string;
	nrTokenIds: string[];
	legTokens: string[];
	widestTokenId: string | null;
	widestTickSize: number;
	widestBid: number | null;
	estTakerUnwindFee: number;
} {
	const c = args.candidate;
	const isDirA = args.direction === "dirA";
	const binTokenId = isDirA
		? c.binary.polarityNegated
			? c.binary.yesTokenId
			: c.binary.noTokenId
		: c.binary.polarityNegated
			? c.binary.noTokenId
			: c.binary.yesTokenId;
	const nrTokenIds = c.negRisk.coveredBuckets.map((b) =>
		isDirA ? b.yesTokenId : b.noTokenId,
	);
	const legTokens = [binTokenId, ...nrTokenIds];
	const fds = [args.binFd, ...args.nrFds];
	const payoff = isDirA ? 1 : c.negRisk.coveredBuckets.length;
	const empty = {
		valid: false,
		payoff,
		sumBid: 0,
		edgeBidBid: 0,
		binTokenId,
		nrTokenIds,
		legTokens,
		widestTokenId: null,
		widestTickSize: 0.01,
		widestBid: null,
		estTakerUnwindFee: 0,
	};
	const legBooks = legTokens.map((t) => args.books.get(t));
	if (
		legBooks.some((b) => !b || b.bestBid === null) ||
		legTokens.length === 0
	) {
		return empty;
	}
	let sumBid = 0;
	let widestIdx = 0;
	let widestSpread = -1;
	for (let i = 0; i < legBooks.length; i++) {
		const b = legBooks[i] as ShadowBookState;
		const tick =
			b.tickSize > 0 && Number.isFinite(b.tickSize) ? b.tickSize : 0.01;
		sumBid += snapToTick(b.bestBid as number, tick, "BUY");
		// Only quote two-sided active legs as widest; dead one-sided books (bestAsk=null) have no active ask to anchor spread.
		const spr = b.bestAsk !== null ? b.bestAsk - (b.bestBid as number) : -1;
		if (spr > widestSpread) {
			widestSpread = spr;
			widestIdx = i;
		}
	}
	let estTakerUnwindFee = 0;
	for (let i = 0; i < legBooks.length; i++) {
		if (widestSpread >= 0 && i === widestIdx) continue;
		const b = legBooks[i] as ShadowBookState;
		if (b.bestAsk === null) continue;
		const f = computeTakerFee(1, b.bestAsk, fds[i]);
		if (Number.isFinite(f)) estTakerUnwindFee += f;
	}
	const wb = legBooks[widestIdx] as ShadowBookState;
	const wTick =
		wb.tickSize > 0 && Number.isFinite(wb.tickSize) ? wb.tickSize : 0.01;
	return {
		valid: true,
		payoff,
		sumBid,
		edgeBidBid: payoff - sumBid,
		binTokenId,
		nrTokenIds,
		legTokens,
		widestTokenId: widestSpread >= 0 ? (legTokens[widestIdx] ?? null) : null,
		widestTickSize: wTick,
		widestBid:
			widestSpread >= 0 ? snapToTick(wb.bestBid as number, wTick, "BUY") : null,
		estTakerUnwindFee,
	};
}

/** Additively record a shadow fill across cash, inventory, and per-pair leg ledger (never overwriting repeat fills). */
export function applyShadowFill(
	state: {
		cash: number;
		inventory: Map<string, number>;
		pairLegLedger: Map<string, Map<string, ShadowFillLedgerEntry>>;
	},
	fill: { pairKey: string; tokenId: string; price: number; shares: number },
): { cost: number } {
	const cost = fill.shares * fill.price;
	state.cash -= cost;
	state.inventory.set(
		fill.tokenId,
		(state.inventory.get(fill.tokenId) ?? 0) + fill.shares,
	);
	let legMap = state.pairLegLedger.get(fill.pairKey);
	if (!legMap) {
		legMap = new Map<string, ShadowFillLedgerEntry>();
		state.pairLegLedger.set(fill.pairKey, legMap);
	}
	const cur = legMap.get(fill.tokenId) ?? {
		totalShares: 0,
		totalCost: 0,
		fillCount: 0,
	};
	cur.totalShares += fill.shares;
	cur.totalCost += cost;
	cur.fillCount += 1;
	legMap.set(fill.tokenId, cur);
	return { cost };
}

/** Compute inventory cost and exact cash conservation error from the additive shadow ledger. */
export function computeShadowReconError(
	startCash: number,
	endCash: number,
	pairLegLedger: ReadonlyMap<
		string,
		ReadonlyMap<string, ShadowFillLedgerEntry>
	>,
	realizedPnlSim: number,
): { invCost: number; reconMaxErr: number } {
	let invCost = 0;
	for (const legMap of pairLegLedger.values()) {
		for (const entry of legMap.values()) {
			invCost += entry.totalCost;
		}
	}
	return {
		invCost,
		reconMaxErr: Math.abs(startCash - endCash - invCost - realizedPnlSim),
	};
}

function writeResearchResult(payload: unknown): void {
	const dest = process.env.POLY_RESEARCH_RESULT_FILE;
	if (!dest) return;
	try {
		const raw = JSON.stringify(payload);
		if (Buffer.byteLength(raw, "utf8") <= 240_000) {
			mkdirSync(dirname(dest), { recursive: true });
			writeFileSync(dest, raw);
		}
	} catch {
		// Non-fatal outside hosted sandbox.
	}
}

async function runShadow(
	censusOrPath: string | ShadowCensusData,
	durationSec: number,
	outPath: string,
	directionMode: ShadowDirectionMode = "both",
) {
	let census: ShadowCensusData;
	if (typeof censusOrPath === "string") {
		if (!existsSync(censusOrPath)) {
			throw new Error(
				`Census file missing: ${censusOrPath}. Run --mode census first.`,
			);
		}
		census = JSON.parse(readFileSync(censusOrPath, "utf8")) as ShadowCensusData;
	} else {
		census = censusOrPath;
	}
	const tokenSet = new Set<string>();
	const seedTicks = new Map<string, number>();
	const pairs = census.auditedPairs.slice(0, 12);
	for (const p of pairs) {
		const bt = p.binTickSize && p.binTickSize > 0 ? p.binTickSize : 0.01;
		tokenSet.add(p.candidate.binary.yesTokenId);
		tokenSet.add(p.candidate.binary.noTokenId);
		seedTicks.set(p.candidate.binary.yesTokenId, bt);
		seedTicks.set(p.candidate.binary.noTokenId, bt);
		for (let i = 0; i < p.candidate.negRisk.coveredBuckets.length; i++) {
			const b = p.candidate.negRisk.coveredBuckets[i] as NonNullable<
				(typeof p.candidate.negRisk.coveredBuckets)[number]
			>;
			const nt = p.nrTickSizes?.[i];
			const tick = nt && nt > 0 ? nt : 0.01;
			tokenSet.add(b.yesTokenId);
			tokenSet.add(b.noTokenId);
			seedTicks.set(b.yesTokenId, tick);
			seedTicks.set(b.noTokenId, tick);
		}
		if (tokenSet.size >= 240) break;
	}
	const assetIds = [...tokenSet].slice(0, 250);
	if (assetIds.length === 0) {
		const emptyOut = {
			generatedAt: new Date().toISOString(),
			durationSec,
			directionMode,
			censusSummary: census.summary ?? null,
			subscribedTokens: 0,
			pairsMonitored: 0,
			note: "No clean cross-event Binary<->NegRisk pairs available for WS shadow.",
			reconMaxErr: 0,
		};
		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, JSON.stringify(emptyOut, null, 2));
		writeResearchResult(emptyOut);
		console.log("[shadow] 0 clean cross-event pairs to subscribe.");
		return emptyOut;
	}

	const dirs: ShadowDirection[] =
		directionMode === "both" ? ["dirA", "dirB"] : [directionMode];
	const dirATokens = new Set<string>();
	const dirBTokens = new Set<string>();
	const dirBPairByTok = new Map<string, string[]>();
	for (const p of pairs) {
		const c = p.candidate;
		dirATokens.add(
			c.binary.polarityNegated ? c.binary.yesTokenId : c.binary.noTokenId,
		);
		const bBin = c.binary.polarityNegated
			? c.binary.noTokenId
			: c.binary.yesTokenId;
		dirBTokens.add(bBin);
		dirBPairByTok.set(bBin, [...(dirBPairByTok.get(bBin) ?? []), c.pairId]);
		for (const b of c.negRisk.coveredBuckets) {
			dirATokens.add(b.yesTokenId);
			dirBTokens.add(b.noTokenId);
			dirBPairByTok.set(b.noTokenId, [
				...(dirBPairByTok.get(b.noTokenId) ?? []),
				c.pairId,
			]);
		}
	}

	console.log(
		`[shadow] Subscribing ${assetIds.length} tokens, ${pairs.length} pairs, dirs=${dirs.join(",")}, ${durationSec}s...`,
	);
	const books = new Map<string, ShadowBookState>();
	let frames = 0;
	let tradeEvents = 0;
	let dirATradeEvents = 0;
	let dirBTradeEvents = 0;
	const dirBTradeEventsByPair = new Map<string, number>();
	let bookSnapshots = 0;
	let priceChanges = 0;
	let reconnects = 0;
	const edgeObsByKey = new Map<string, number[]>();
	const dislocActiveStart = new Map<string, number>();
	const dislocDurationsSec: number[] = [];
	const unwindFeeByKey = new Map<string, number>();

	const startCash = 1000.0;
	const simState = {
		cash: startCash,
		inventory: new Map<string, number>(),
		pairLegLedger: new Map<string, Map<string, ShadowFillLedgerEntry>>(),
	};
	let simFills = 0;
	let dirASimFills = 0;
	let dirBSimFills = 0;
	let simPairsEvaluated = 0;
	const realizedPnlSim = 0;
	const activeBids = new Map<
		string,
		{
			pairId: string;
			pairKey: string;
			direction: ShadowDirection;
			tokenId: string;
			price: number;
			shares: number;
			placedAt: number;
		}
	>();

	const evaluatePairs = (tsMs: number) => {
		for (const p of pairs) {
			const c = p.candidate;
			for (const dir of dirs) {
				const key = `${dir}:${c.pairId}`;
				const ev = evaluatePairDirection({
					candidate: c,
					direction: dir,
					books,
					binFd: p.binFd,
					nrFds: p.nrFds,
				});
				if (!ev.valid) continue;
				simPairsEvaluated += 1;
				const arr = edgeObsByKey.get(key) ?? [];
				arr.push(ev.edgeBidBid);
				if (arr.length > 5000) arr.shift();
				edgeObsByKey.set(key, arr);
				unwindFeeByKey.set(key, ev.estTakerUnwindFee);

				const bidKey = `${dir}:${ev.widestTokenId ?? ""}`;
				if (
					ev.edgeBidBid >= 0.02 &&
					ev.widestTokenId !== null &&
					ev.widestBid !== null
				) {
					if (!dislocActiveStart.has(key)) dislocActiveStart.set(key, tsMs);
					if (!activeBids.has(bidKey) && simState.cash >= 10) {
						activeBids.set(bidKey, {
							pairId: c.pairId,
							pairKey: key,
							direction: dir,
							tokenId: ev.widestTokenId,
							price: ev.widestBid,
							shares: 10,
							placedAt: tsMs,
						});
					}
				} else {
					const st = dislocActiveStart.get(key);
					if (st !== undefined) {
						dislocDurationsSec.push((tsMs - st) / 1000);
						dislocActiveStart.delete(key);
					}
					for (const [bk, ord] of activeBids) {
						if (ord.pairKey === key) activeBids.delete(bk);
					}
				}
			}
		}
	};

	const startMs = Date.now();
	const endMs = startMs + durationSec * 1000;

	const connectOnce = () =>
		new Promise<void>((resDone) => {
			const ws = new WebSocket(
				"wss://ws-subscriptions-clob.polymarket.com/ws/market",
			);
			let closed = false;
			const killer = setInterval(() => {
				if (Date.now() >= endMs && !closed) {
					closed = true;
					clearInterval(killer);
					ws.close();
					resDone();
				}
			}, 1000);

			ws.addEventListener("open", () => {
				ws.send(JSON.stringify({ assets_ids: assetIds, type: "market" }));
			});

			ws.addEventListener("message", (ev) => {
				frames += 1;
				const now = Date.now();
				let parsed: unknown;
				try {
					parsed = JSON.parse(String(ev.data));
				} catch {
					return;
				}
				const msgs = Array.isArray(parsed) ? parsed : [parsed];
				let sawBook = false;
				let sawTrade = false;
				for (const m of msgs) {
					if (!m || typeof m !== "object") continue;
					const msg = m as Record<string, unknown>;
					const et = String(msg.event_type ?? "");
					if (et === "book") {
						sawBook = true;
						bookSnapshots += 1;
						const aid = String(msg.asset_id ?? "");
						if (!aid) continue;
						const bidsMap = new Map<number, number>();
						const asksMap = new Map<number, number>();
						for (const l of (msg.bids as Array<{
							price: string;
							size: string;
						}>) ?? []) {
							const px = Number(l.price);
							const sz = Number(l.size);
							if (sz > 0) bidsMap.set(px, sz);
						}
						for (const l of (msg.asks as Array<{
							price: string;
							size: string;
						}>) ?? []) {
							const px = Number(l.price);
							const sz = Number(l.size);
							if (sz > 0) asksMap.set(px, sz);
						}
						const rawTick = Number(msg.tick_size);
						const tickSize =
							Number.isFinite(rawTick) && rawTick > 0
								? rawTick
								: (seedTicks.get(aid) ?? 0.01);
						books.set(aid, {
							bestBid: bidsMap.size > 0 ? Math.max(...bidsMap.keys()) : null,
							bestAsk: asksMap.size > 0 ? Math.min(...asksMap.keys()) : null,
							tickSize,
							bids: bidsMap,
							asks: asksMap,
						});
					} else if (et === "price_change") {
						priceChanges += 1;
						const changes =
							(msg.price_changes as Array<Record<string, unknown>>) ?? [];
						for (const ch of changes) {
							const aid = String(ch.asset_id ?? "");
							const b = books.get(aid);
							if (!b) continue;
							const px = Number(ch.price);
							const sz = Number(ch.size);
							const side = String(ch.side ?? "").toUpperCase();
							const target = side === "BUY" ? b.bids : b.asks;
							if (sz <= 0) target.delete(px);
							else target.set(px, sz);
							b.bestBid = b.bids.size > 0 ? Math.max(...b.bids.keys()) : null;
							b.bestAsk = b.asks.size > 0 ? Math.min(...b.asks.keys()) : null;
						}
					} else if (et === "last_trade_price") {
						sawTrade = true;
						tradeEvents += 1;
						const aid = String(msg.asset_id ?? "");
						if (dirATokens.has(aid)) dirATradeEvents += 1;
						if (dirBTokens.has(aid)) {
							dirBTradeEvents += 1;
							for (const pid of dirBPairByTok.get(aid) ?? []) {
								dirBTradeEventsByPair.set(
									pid,
									(dirBTradeEventsByPair.get(pid) ?? 0) + 1,
								);
							}
						}
						const px = Number(msg.price);
						const sz = Number(msg.size ?? 0);
						for (const [bk, rest] of activeBids) {
							if (
								rest.tokenId === aid &&
								px < rest.price &&
								sz > 0 &&
								now >= rest.placedAt + 200
							) {
								const fillSh = Math.min(rest.shares, sz);
								applyShadowFill(simState, {
									pairKey: rest.pairKey,
									tokenId: aid,
									price: rest.price,
									shares: fillSh,
								});
								simFills += 1;
								if (rest.direction === "dirA") dirASimFills += 1;
								else dirBSimFills += 1;
								activeBids.delete(bk);
							}
						}
					}
				}
				if (sawBook || sawTrade || frames % 25 === 0) evaluatePairs(now);
			});

			ws.addEventListener("close", () => {
				if (!closed) {
					closed = true;
					clearInterval(killer);
					resDone();
				}
			});
			ws.addEventListener("error", () => {
				if (!closed) {
					closed = true;
					clearInterval(killer);
					ws.close();
					resDone();
				}
			});
		});

	while (Date.now() < endMs) {
		await connectOnce();
		if (Date.now() < endMs) {
			reconnects += 1;
			await sleep(1500);
		}
	}

	let invMtm = 0;
	for (const [aid, sh] of simState.inventory) {
		const b = books.get(aid);
		const mid =
			b?.bestBid !== null && b?.bestAsk !== null && b
				? (b.bestBid + b.bestAsk) / 2
				: (b?.bestBid ?? b?.bestAsk ?? 0);
		invMtm += sh * mid;
	}
	const { invCost, reconMaxErr } = computeShadowReconError(
		startCash,
		simState.cash,
		simState.pairLegLedger,
		realizedPnlSim,
	);
	const closedAtEnd = Date.now();
	for (const st of dislocActiveStart.values()) {
		dislocDurationsSec.push((closedAtEnd - st) / 1000);
	}

	const pairSummaries = [...edgeObsByKey.entries()].map(([key, obs]) => {
		const [direction, ...rest] = key.split(":");
		const pairId = rest.join(":");
		const p50 = sortedQuantile(obs, 0.5);
		const estFee = unwindFeeByKey.get(key) ?? 0;
		return {
			direction,
			pairId,
			observations: obs.length,
			p50EdgeBidBid: p50,
			p75EdgeBidBid: sortedQuantile(obs, 0.75),
			p90EdgeBidBid: sortedQuantile(obs, 0.9),
			maxEdgeBidBid: Math.max(...obs),
			estTakerUnwindFee: estFee,
			p50NetAfterUnwindFee: p50 - estFee,
			dirBTradeEvents:
				direction === "dirB" ? (dirBTradeEventsByPair.get(pairId) ?? 0) : 0,
		};
	});

	const out = {
		generatedAt: new Date().toISOString(),
		durationSec: (Date.now() - startMs) / 1000,
		directionMode,
		censusSummary: census.summary ?? null,
		pairsAuditedRest: pairs.map((p) => ({
			pairId: p.candidate.pairId,
			daysToExpiry: p.candidate.daysToExpiry,
			binTickSize: p.binTickSize ?? 0.01,
			nrTickSizes: p.nrTickSizes ?? [],
			binFd: p.binFd,
			metrics25: p.metrics?.[1] ?? null,
		})),
		subscribedTokens: assetIds.length,
		pairsMonitored: pairs.length,
		frames,
		bookSnapshots,
		priceChanges,
		tradeEvents,
		dirATradeEvents,
		dirBTradeEvents,
		reconnects,
		simPairsEvaluated,
		simFills,
		dirASimFills,
		dirBSimFills,
		openInventoryCostUsd: invCost,
		openInventoryMtmUsd: invMtm,
		mtmPnlUsd: invMtm - invCost,
		reconMaxErr,
		dislocationEpisodes: dislocDurationsSec.length,
		dislocationDurSec:
			dislocDurationsSec.length > 0
				? {
						p50: sortedQuantile(dislocDurationsSec, 0.5),
						p75: sortedQuantile(dislocDurationsSec, 0.75),
						p90: sortedQuantile(dislocDurationsSec, 0.9),
					}
				: null,
		pairSummaries,
	};
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(out, null, 2));
	writeResearchResult(out);
	console.log(`[shadow] Done -> ${outPath}`);
	console.log(JSON.stringify(out, null, 2));
	return out;
}

function parseFlag(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main() {
	const args = process.argv.slice(2);
	const mode = parseFlag(args, "--mode") ?? "census";
	const rawDir = parseFlag(args, "--direction") ?? "both";
	if (rawDir !== "both" && rawDir !== "dirA" && rawDir !== "dirB") {
		throw new Error(`Unknown --direction ${rawDir}; expected both|dirA|dirB`);
	}
	const maxEvents = Number(parseFlag(args, "--max-events") ?? "1600");
	const durationSec = Number(parseFlag(args, "--duration-sec") ?? "900");
	const cacheDir = resolve(
		parseFlag(args, "--cache-dir") ?? DEFAULT_MATCHER_CACHE,
	);
	const censusOut = resolve(
		parseFlag(args, "--census-out") ?? DEFAULT_CENSUS_OUT,
	);
	const shadowOut = resolve(parseFlag(args, "--out") ?? DEFAULT_SHADOW_OUT);

	if (mode === "census") {
		const res = await runCensus(maxEvents, censusOut, cacheDir);
		writeResearchResult(res);
	} else if (mode === "shadow") {
		await runShadow(censusOut, durationSec, shadowOut, rawDir);
	} else if (mode === "census-and-shadow") {
		const res = await runCensus(maxEvents, censusOut, cacheDir);
		await runShadow(res, durationSec, shadowOut, rawDir);
	} else {
		throw new Error(
			`Unknown --mode ${mode}; expected census, shadow, or census-and-shadow`,
		);
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
