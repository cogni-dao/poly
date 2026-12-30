#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/regime-classifier-audit`
 * Purpose: Sterile causal online `PricingRegimeClassifier` (PR #988) & PIT feature
 *   audit across non-lockbox `preview/` R2 events + crypto/weather/NegRisk cohorts,
 *   hosted R2 L2 catalog comparison, and EU live L2 WS parity (`spike.5041`).
 * Scope: Read-only research CLI under `scripts/quant/`. Imports pure shared
 *   `pricing-regime-classifier` and `streaming-feature-engine` plus safe Node
 *   builtins only. Zero runtime edits, zero wallet keys, zero writes.
 * Invariants:
 *   - LOCKBOX_UNTOUCHED: `preview/cd7425ab858c` throws immediately.
 *   - STRICTLY_CAUSAL: `classify(bars[0..k]).at(-1) == classify(bars)[k]`; >=1s fill delay.
 *   - FIVE_TERM_CONSERVATION: `T1 + T2 + T3 + T4 + T5 === netPnl` (`err < 1e-9`).
 *   - ANTI_FALSE_KILL: scoped verdicts only; live capital stays BLOCK RELEASE.
 * Links: https://poly.cognidao.org/work/items/spike.5041,
 *   https://poly.cognidao.org/knowledge/pricing-regime-classifier
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI quant research tool

import {
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	classifyPricingRegimeFromSnapshot,
	classifyPricingRegimeSeries,
	createPricingRegimeClassifier,
	DEFAULT_PRICING_REGIME_CONFIG,
	isPricingRegimeToxic,
	type PricingRegime,
	type PricingRegimeBarObservation,
	type PricingRegimeConfig,
	type PricingRegimeSignal,
} from "../../app/src/features/market-features/pricing-regime-classifier";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureSnapshot,
} from "../../app/src/features/market-features/streaming-feature-engine";

export type VerticalKey = "sports" | "crypto" | "weather" | "negrisk";
export type SplitKey = "DEV" | "VAL";
export type ArmName =
	| "A0_StaticMM"
	| "A1_PR988_BarFreeze"
	| "A2_PR988_SnapshotFreeze"
	| "A3_PR988_RegimeSkew"
	| "A4_PIT_CompositeFreeze"
	| "A5_PIT_RegimeSkew"
	| "A6_VolJumpFreezeOnly"
	| "A7_TakerMomentumRide";

export const ARM_NAMES: readonly ArmName[] = Object.freeze([
	"A0_StaticMM",
	"A1_PR988_BarFreeze",
	"A2_PR988_SnapshotFreeze",
	"A3_PR988_RegimeSkew",
	"A4_PIT_CompositeFreeze",
	"A5_PIT_RegimeSkew",
	"A6_VolJumpFreezeOnly",
	"A7_TakerMomentumRide",
]);
export const PRE_REGISTERED_TRIALS = ARM_NAMES.length;
export const LOCKBOX_BOOT_IDS: ReadonlySet<string> = new Set(["cd7425ab858c"]);
export const MAX_RESULT_BYTES = 22_000;

const EPS = 1e-9;
const GAMMA_BASE = "https://gamma-api.polymarket.com";
const DATA_BASE = "https://data-api.polymarket.com";
const CLOB_BASE = "https://clob.polymarket.com";
const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

const ETHICS_BLOCK_RE =
	/\b(ceasefire|military strike|airstrike|invade|invasion|bomb\b|missile|nuclear weapon|war with|assassinat|coup\b|fda\b|approval.*drug|phase [23] trial|merger|acquire|acquisition|takeover|buyout|ceo (step|resign|fire|leave|out|named)|indict|indictment|arrested|criminal charge|guilty|scotus|supreme court|bachelor|bachelorette|survivor\b|big brother|love island|american idol|masked singer|rupaul|reality tv|grammy winner pre|oscars? leaked|pre-taped|spoiler|custody|xi-jinping-out)\b/i;
const SPORTS_PREFIX_RE =
	/^(nba|nhl|nfl|mlb|cfb|cbb|cwbb|epl|ucl|laliga|serie|bund|mls|atp|wta|itf|ufc|mma|cs2|csgo|dota2|lol|val|r6siege|khl|cehl|shl|ahl|bk[a-z]+|utr|cric|idn1|isp|aze1|egy1|uae1|mar1|tha1|por|fra|ger|ita|esp|ned|tur|mex|arg|bra|euroleague)-/;

export interface AnchorEventRef {
	slug: string;
	bootId: string;
	vertical: VerticalKey;
}

const ANCHOR_GROUPS: Readonly<Record<string, readonly string[]>> = {
	"2eff17b03dec|weather": [
		"highest-temperature-in-ankara-on-december-29-2026",
		"highest-temperature-in-atlanta-on-december-29-2026",
		"highest-temperature-in-austin-on-december-29-2026",
		"highest-temperature-in-austin-on-december-30-2026",
		"highest-temperature-in-beijing-on-december-29-2026",
		"highest-temperature-in-busan-on-december-30-2026",
		"highest-temperature-in-chongqing-on-december-29-2026",
		"highest-temperature-in-guangzhou-on-december-29-2026",
		"highest-temperature-in-houston-on-december-29-2026",
		"highest-temperature-in-los-angeles-on-december-28-2026",
		"highest-temperature-in-manila-on-december-29-2026",
		"highest-temperature-in-miami-on-december-28-2026",
		"highest-temperature-in-munich-on-december-29-2026",
		"highest-temperature-in-nyc-on-december-28-2026",
		"highest-temperature-in-paris-on-december-29-2026",
		"highest-temperature-in-paris-on-december-30-2026",
		"highest-temperature-in-seoul-on-december-29-2026",
		"highest-temperature-in-shanghai-on-december-30-2026",
		"highest-temperature-in-tokyo-on-december-30-2026",
		"highest-temperature-in-warsaw-on-december-28-2026",
	],
	"719b0c7712ee|sports": [
		"cbb-ipfw-wisc-2026-12-22",
		"cbb-stmn-stan-2026-12-22",
		"cbb-creigh-xav-2026-12-22",
		"cbb-lehi-aubrn-2026-12-22",
		"cbb-okl-smu-2026-12-22",
		"cfb-arzst-wash-2026-12-22",
		"cbb-evans-valp-2026-12-22",
		"cbb-harvrd-stmry-2026-12-22",
		"cbb-lasal-byu-2026-12-22",
		"cbb-sutah-utah-2026-12-22",
		"nhl-las-ana-2026-12-22",
		"nhl-sj-sea-2026-12-22",
		"cbb-calpol-unlv-2026-12-22",
		"cbb-ndkst-csunr-2026-12-22",
		"cbb-pacfc-sacst-2026-12-22",
		"cbb-ucdv-sea-2026-12-22",
		"cbb-washst-ewash-2026-12-22",
		"cbb-wmich-usc-2026-12-22",
		"nba-dal-gsw-2026-12-22",
		"cbb-alast-hawaii-2026-12-22",
		"idn1-mau-per-2026-12-23",
		"cs2-aa2-dnk2-2026-12-23",
		"cs2-dep-ce5-2026-12-23",
		"cs2-lun-eli3-2026-12-23",
		"cs2-ww-young2-2026-12-23",
		"dota2-spirit1-legend1-2026-12-23",
		"cs2-eli3-aa2-2026-12-23",
		"cs2-dnk2-lun-2026-12-23",
		"cs2-dep-young2-2026-12-23",
		"cs2-ce5-ww-2026-12-23",
		"cs2-ff-navij1-2026-12-23",
		"cs2-tcf-for10-2026-12-23",
		"dota2-z10-trolld-2026-12-23",
		"dota2-nsclub-daxakc-2026-12-23",
		"itf-weber1-delage1-2026-12-23",
		"itf-sornla1-funk1-2026-12-23",
		"itf-bax1-ziegan1-2026-12-23",
		"itf-chaudh1-kuwata1-2026-12-23",
		"itf-tzeng1-yashin1-2026-12-23",
		"itf-mundhe1-nepliy1-2026-12-23",
		"itf-ariful1-pawlik1-2026-12-23",
		"itf-reguer1-bednar1-2026-12-23",
		"itf-muelle1-fitria1-2026-12-23",
		"itf-takaha1-susant1-2026-12-23",
		"itf-szieda1-yuldas1-2026-12-23",
		"itf-akan1-yilmaz2-2026-12-23",
		"itf-ciric1-afanas1-2026-12-23",
		"itf-jianu1-mujaki1-2026-12-23",
		"itf-glushk1-dogan1-2026-12-23",
		"itf-carave1-sancil1-2026-12-23",
		"itf-kartse2-bianch2-2026-12-23",
		"utr-takahas-miyazat-2026-12-21",
		"utr-shibano-kuroda-2026-12-21",
		"utr-teso-ito-2026-12-21",
		"utr-nagatom-nishika-2026-12-21",
	],
	"99f98ef55d2f|sports": [
		"cwbb-camp-rich-2026-12-22",
		"cwbb-maslow-neast-2026-12-22",
		"cbb-chsou-iupui-2026-12-22",
		"cbb-coast-wm-2026-12-22",
		"cbb-wkent-tulane-2026-12-22",
		"idn1-pje-pej-2026-12-22",
		"isp-goa-mob-2026-12-22",
		"aze1-sum-kap-2026-12-22",
		"egy1-apc-se-2026-12-22",
		"egy1-aqs-wds-2026-12-22",
		"dota2-ecp-v2-2026-12-22",
		"dota2-st1-avicet-2026-12-22",
		"dota2-modus-kalmy-2026-12-22",
		"dota2-nsclub-kc-2026-12-22",
		"dota2-yes-spirit1-2026-12-22",
		"val-bbl1-ef-2026-12-22",
		"dota2-nsclub-rostik1-2026-12-22",
		"dota2-p-v2-2026-12-22",
		"dota2-z10-lvlup1-2026-12-22",
		"dota2-z10-synaps-2026-12-19-dh2",
		"cs2-overdrive-shad-2026-12-22",
		"dota2-gpktea-st1-2026-12-22",
		"itf-olszak1-coppi1-2026-12-22",
		"itf-chetou1-altukh1-2026-12-22",
		"itf-schlie1-ritzer1-2026-12-22",
		"utr-maloney-bush-2026-12-22",
		"utr-black-rajecki-2026-12-22",
		"utr-blaydes-tomizaw-2026-12-22",
		"cehl-mot-olo-2026-12-22",
		"cehl-vit-lit-2026-12-22",
		"khl-csk-avt-2026-12-22",
		"khl-tor-ska-2026-12-22",
		"khl-spa-hcd-2026-12-22",
		"cehl-dyn-kar-2026-12-22",
		"cehl-kom-mou-2026-12-22",
		"cehl-lib-hck-2026-12-22",
	],
	"cba2c57e97e9|sports": [
		"nba-sas-nyk-2026-12-25",
		"nfl-gb-chi-2026-12-25",
		"uae1-jaz-ald-2026-12-25",
		"uae1-sah-alw-2026-12-25",
		"mar1-kaa-fus-2026-12-25",
	],
	"f777ba93c757|crypto": [
		"what-price-will-bitcoin-hit-on-december-29-2026",
		"what-price-will-xrp-hit-on-december-29-2026",
	],
	"f777ba93c757|weather": [
		"highest-temperature-in-san-francisco-on-december-29-2026",
		"lowest-temperature-in-austin-on-december-29-2026",
		"lowest-temperature-in-los-angeles-on-december-29-2026",
		"lowest-temperature-in-mexico-city-on-december-29-2026",
		"lowest-temperature-in-miami-on-december-29-2026",
		"lowest-temperature-in-nyc-on-december-29-2026",
	],
	"f777ba93c757|sports": [
		"cbb-airf-utah-2026-12-29",
		"cbb-chist-nw-2026-12-29",
		"cbb-den-col-2026-12-29",
		"cbb-frest-ucirv-2026-12-29",
		"cbb-ncst-mia-2026-12-29",
		"cbb-nwst-sfaus-2026-12-29",
		"cbb-pacfc-utahst-2026-12-29",
		"cbb-pepp-loymry-2026-12-29",
		"cbb-sdst-ucla-2026-12-29",
		"cbb-valp-bradly-2026-12-29",
		"cfb-hou-ore-2026-12-29",
		"cs2-lvg-wxm-2026-12-29",
		"nba-bkn-por-2026-12-29",
		"nba-hou-lal-2026-12-29",
		"nba-phi-sac-2026-12-29",
	],
};

/** 139 non-lockbox `preview/` R2 anchor events (`dev`+`val` splits + `f777ba93c757` settled; zero `cd7425ab858c`, zero PnL filter). */
export const NON_LOCKBOX_R2_ANCHOR_EVENTS: readonly AnchorEventRef[] =
	Object.freeze(
		Object.entries(ANCHOR_GROUPS).flatMap(([k, slugs]) => {
			const [bootId, vertical] = k.split("|") as [string, VerticalKey];
			return slugs.map((slug) => ({ slug, bootId, vertical }));
		}),
	);

export interface FeeDescriptor {
	r: number;
	e: number;
	to?: boolean;
}
export interface RawTradeV2 {
	timestamp?: number;
	price?: number | string;
	size?: number | string;
	side?: string;
	outcome?: string;
	outcome_index?: number;
	transaction_hash?: string;
}
export interface NormalizedPrint {
	tsMs: number;
	pYes: number;
	size: number;
	sideYes: "BUY" | "SELL";
	txHash: string;
}
export interface CausalBar {
	index: number;
	openMs: number;
	closeMs: number;
	firstTsMs: number;
	lastTsMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
	vwap: number;
	buyVol: number;
	sellVol: number;
	tradeCount: number;
}
export interface BarFeatureRow {
	index: number;
	closeMs: number;
	price: number;
	barSignal: PricingRegimeSignal;
	snapshotSignal: PricingRegimeSignal;
	snapshot: StreamingFeatureSnapshot;
	rvShort: number;
	rvLong: number;
	rvRatio: number;
	bnsJumpRatio: number;
	rho1: number | null;
	vr5: number | null;
	ouHalfLifeBars: number | null;
	tfi: number;
	jumpBurstRate: number;
	hawkesLambda: number;
	cusumMax: number;
	timeToExpirySec: number | null;
}
export interface FiveTermFillInput {
	side: 1 | -1;
	shares: number;
	fillPx: number;
	midT: number;
	mid60: number;
	mid300: number;
	ySettle: number;
	incentivesUsd: number;
	feeUsd: number;
}
export interface FiveTermMarkout {
	t1HalfSpread: number;
	t2Toxicity60s: number;
	m60Usd: number;
	t3aDrift60To300: number;
	m300Usd: number;
	t3bDrift300ToSettle: number;
	t3MacroDrift: number;
	t4Incentives: number;
	t5Fees: number;
	netPnl: number;
	reconErr: number;
}
export interface PreparedMarket {
	conditionId: string;
	eventSlug: string;
	vertical: VerticalKey;
	source: "r2_preview" | "gamma_supplement";
	bootId: string | null;
	negRisk: boolean;
	eventTimeMs: number;
	endDateMs: number | null;
	winnerYes: 0 | 1;
	fd: FeeDescriptor | null;
	mts: number;
	hasInteriorSubCent: boolean;
	truncated: boolean;
	prints: readonly NormalizedPrint[];
	bars: readonly CausalBar[];
	features: readonly BarFeatureRow[];
	split?: SplitKey;
}
export interface PitCalibration {
	rvRatioQ: number;
	rho1Q: number;
	tfiQ: number;
	jumpQ: number;
	skewTicks: 1 | 2;
	devSamples: number;
}
export interface ArmMarketResult {
	eventSlug: string;
	vertical: VerticalKey;
	source: "r2_preview" | "gamma_supplement";
	fills: number;
	fwd60Fills: number;
	fwd300Fills: number;
	shares: number;
	t1HalfSpread: number;
	t2Toxicity60s: number;
	m60Usd: number;
	m60CentsSum: number;
	m60Shares: number;
	t3aDrift60To300: number;
	m300CentsSum: number;
	m300Shares: number;
	t3bDrift300ToSettle: number;
	t3MacroDrift: number;
	t4Incentives: number;
	t5Fees: number;
	netPnl: number;
	maxReconErr: number;
	regimeFills: Partial<
		Record<
			PricingRegime,
			{ n: number; m60Sum: number; sh: number; net: number }
		>
	>;
}
export interface EventStats {
	n: number;
	mean: number;
	sd: number;
	se: number;
	tStat: number;
	tBonf: number;
	total: number;
	exTop3: number;
	h1: number;
	h2: number;
	dsr: number;
}
export interface PairedDiffStats {
	n: number;
	meanDiff: number;
	sdDiff: number;
	seDiff: number;
	tStat: number;
	tBonf: number;
	totalDiff: number;
}
export interface CatalogRunMarket {
	conditionId: string;
	eventSlug: string;
	sport?: string;
	marketType?: string;
	negRisk?: boolean;
	settled?: boolean;
	fills?: number;
	netUsdc?: number;
	feesUsdc?: number;
}
export interface CatalogRunFill {
	t: number;
	conditionId: string;
	price: number;
	shares: number;
	side?: "BUY" | "SELL";
	markout60sCents?: number | null;
	markout300sCents?: number | null;
}
export interface CatalogRunArm {
	spec: string;
	fillsCount: number;
	marketsWithFills: number;
	settledMarkets: number;
	settledNetUsdc: number;
	feesUsdc: number;
	markout60sMeanCents?: number | null;
	markout300sMeanCents?: number | null;
	refusedByReason?: Readonly<Record<string, number>>;
	markets?: readonly CatalogRunMarket[];
	fills?: readonly CatalogRunFill[];
}
export interface CatalogRunLike {
	runId: string;
	status: string;
	summary?: {
		bootId?: string | null;
		algorithmId?: string | null;
		catalogArms?: readonly CatalogRunArm[];
	} | null;
	manifest?: { algorithmId?: string | null } | null;
}

const clamp = (v: number, lo: number, hi: number): number =>
	v < lo ? lo : v > hi ? hi : v;
const r4 = (v: number): number =>
	Number.isFinite(v) ? Math.round(v * 10_000) / 10_000 : 0;
const probToLogit = (p: number): number => {
	const c = clamp(p, 0.001, 0.999);
	return Math.log(c / (1 - c));
};

export function assertNonLockboxBoot(bootId: string): void {
	const norm = bootId
		.trim()
		.toLowerCase()
		.replace(/^preview\//, "")
		.replace(/\/+$/, "");
	for (const lb of LOCKBOX_BOOT_IDS) {
		if (norm === lb || norm.startsWith(lb) || norm.includes(lb)) {
			throw new Error(`LOCKBOX_VIOLATION: boot "${bootId}" is sealed lockbox`);
		}
	}
}

export function canonicalEventSlug(slug: string): string {
	const s = slug.trim().toLowerCase();
	return s.endsWith("-more-markets") ? s.slice(0, -13) : s;
}

export function isEthicsBlocked(text: string): boolean {
	return ETHICS_BLOCK_RE.test(text);
}

export function classifyVertical(slug: string, negRisk: boolean): VerticalKey {
	const s = canonicalEventSlug(slug);
	if (
		/(temperature|weather|precipitation|rainfall|snowfall|highest-temp|lowest-temp)/.test(
			s,
		)
	)
		return "weather";
	if (/(^|-)(btc|bitcoin|eth|ethereum|sol|solana|xrp|crypto)(-|$)/.test(s))
		return "crypto";
	if (SPORTS_PREFIX_RE.test(s)) return "sports";
	return negRisk ? "negrisk" : "sports";
}

export function computeTakerFee(
	shares: number,
	price: number,
	fd?: FeeDescriptor | null,
): number {
	if (
		!Number.isFinite(shares) ||
		!Number.isFinite(price) ||
		shares <= 0 ||
		price <= 0 ||
		price >= 1
	)
		return 0;
	if (!fd || !Number.isFinite(fd.r) || fd.r <= 0) return 0;
	const exp = Number.isFinite(fd.e) ? fd.e : 1;
	return (
		Math.round(shares * fd.r * (price * (1 - price)) ** exp * 100_000) / 100_000
	);
}

export function effectiveTickSize(
	price: number,
	mts: number,
	hasInteriorSubCent: boolean,
): number {
	const safe = Number.isFinite(mts) && mts > 0 && mts <= 0.1 ? mts : 0.01;
	return safe < 0.01 && price >= 0.04 && price <= 0.96 && !hasInteriorSubCent
		? 0.01
		: safe;
}

export function snapToTick(
	price: number,
	tick: number,
	dir: "floor" | "ceil",
): number {
	const scale = Math.max(
		1,
		Math.round(1 / (Number.isFinite(tick) && tick > 0 ? tick : 0.01)),
	);
	const raw = price * scale;
	const ticks = dir === "floor" ? Math.floor(raw + EPS) : Math.ceil(raw - EPS);
	return clamp(ticks, 1, scale - 1) / scale;
}

export function normCdf(x: number): number {
	const s = x < 0 ? -1 : 1;
	const z = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * z);
	const erf =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
			t *
			Math.exp(-z * z);
	return 0.5 * (1 + s * erf);
}

export function normInv(p: number): number {
	const pc = clamp(p, 1e-12, 1 - 1e-12);
	const a = [
		-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
		-30.66479806614716, 2.506628277459239,
	];
	const b = [
		-54.47609879822406, 161.5858368580409, -155.6989798598866,
		66.80131188771972, -13.28068155288572,
	];
	const c = [
		-0.007784894002430293, -0.3223964580411365, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	];
	const d = [
		0.007784695709041462, 0.3224671290700398, 2.445134137142996,
		3.754408661907416,
	];
	if (pc < 0.02425) {
		const q = Math.sqrt(-2 * Math.log(pc));
		return (
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (pc <= 0.97575) {
		const q = pc - 0.5;
		const r = q * q;
		return (
			((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
				q) /
			(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - pc));
	return (
		-(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
		((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
	);
}

export function bonferroniThreshold(nTrials: number, oneSided = true): number {
	return normInv(
		1 - (oneSided ? 0.05 : 0.025) / Math.max(1, Math.floor(nTrials)),
	);
}

export function deflatedSharpeRatio(
	returns: readonly number[],
	nTrials: number,
): number {
	const n = returns.length;
	if (n < 5) return 0;
	const mean = returns.reduce((s, x) => s + x, 0) / n;
	let m2 = 0,
		m3 = 0,
		m4 = 0;
	for (const x of returns) {
		const d = x - mean;
		const d2 = d * d;
		m2 += d2;
		m3 += d2 * d;
		m4 += d2 * d2;
	}
	const v = m2 / Math.max(1, n - 1);
	if (v <= 1e-18) return 0;
	const sr = mean / Math.sqrt(v);
	const popSd = Math.sqrt(m2 / n);
	const skew = popSd > 1e-12 ? m3 / n / popSd ** 3 : 0;
	const kurt = popSd > 1e-12 ? m4 / n / popSd ** 4 : 3;
	const tr = Math.max(1, Math.floor(nTrials));
	const sr0 =
		tr <= 1
			? 0
			: ((1 - 0.5772156649) * normInv(1 - 1 / tr) +
					0.5772156649 * normInv(1 - 1 / (tr * Math.E))) /
				Math.sqrt(n);
	const denom = Math.sqrt(
		Math.max(1e-12, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr),
	);
	return clamp(normCdf(((sr - sr0) * Math.sqrt(n - 1)) / denom), 0, 1);
}

export function eventClusteredStats(
	values: readonly number[],
	nTrials = PRE_REGISTERED_TRIALS,
): EventStats {
	const n = values.length;
	const tBonf = r4(bonferroniThreshold(nTrials, true));
	if (n === 0)
		return {
			n: 0,
			mean: 0,
			sd: 0,
			se: 0,
			tStat: 0,
			tBonf,
			total: 0,
			exTop3: 0,
			h1: 0,
			h2: 0,
			dsr: 0,
		};
	const total = values.reduce((s, x) => s + x, 0);
	const mean = total / n;
	const sd =
		n > 1
			? Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1))
			: 0;
	const se = n > 1 ? sd / Math.sqrt(n) : 0;
	const sorted = [...values].sort((a, b) => b - a);
	const mid = Math.floor(n / 2);
	return {
		n,
		mean: r4(mean),
		sd: r4(sd),
		se: r4(se),
		tStat: r4(se > 1e-12 ? mean / se : 0),
		tBonf,
		total: r4(total),
		exTop3: r4(sorted.slice(Math.min(3, n)).reduce((s, x) => s + x, 0)),
		h1: r4(values.slice(0, mid).reduce((s, x) => s + x, 0)),
		h2: r4(values.slice(mid).reduce((s, x) => s + x, 0)),
		dsr: r4(deflatedSharpeRatio(values, nTrials)),
	};
}

export function pairedEventDiffStats(
	armMap: ReadonlyMap<string, number>,
	ctrlMap: ReadonlyMap<string, number>,
	nTrials = PRE_REGISTERED_TRIALS,
): PairedDiffStats {
	const keys = [...new Set([...armMap.keys(), ...ctrlMap.keys()])].sort();
	const st = eventClusteredStats(
		keys.map((k) => (armMap.get(k) ?? 0) - (ctrlMap.get(k) ?? 0)),
		nTrials,
	);
	return {
		n: st.n,
		meanDiff: st.mean,
		sdDiff: st.sd,
		seDiff: st.se,
		tStat: st.tStat,
		tBonf: st.tBonf,
		totalDiff: st.total,
	};
}

export interface SplitCandidate {
	eventSlug: string;
	vertical: VerticalKey;
	eventTimeMs: number;
	bootId?: string | null;
}

export function assignStratifiedChronologicalSplits<T extends SplitCandidate>(
	items: readonly T[],
	devRatio = 0.6,
): { dev: T[]; val: T[]; splitBySlug: Map<string, SplitKey> } {
	const groups = new Map<
		string,
		{ slug: string; vertical: VerticalKey; timeMs: number; items: T[] }
	>();
	for (const item of items) {
		if (item.bootId) assertNonLockboxBoot(item.bootId);
		const slug = canonicalEventSlug(item.eventSlug);
		const t =
			item.eventTimeMs > 0 && Number.isFinite(item.eventTimeMs)
				? item.eventTimeMs
				: 0;
		const g = groups.get(slug);
		if (!g)
			groups.set(slug, {
				slug,
				vertical: item.vertical,
				timeMs: t,
				items: [item],
			});
		else {
			if (t > 0 && (g.timeMs === 0 || t < g.timeMs)) g.timeMs = t;
			g.items.push(item);
		}
	}
	const byV = new Map<
		VerticalKey,
		Array<{ slug: string; timeMs: number; items: T[] }>
	>();
	for (const g of groups.values()) {
		const a = byV.get(g.vertical) ?? [];
		a.push(g);
		byV.set(g.vertical, a);
	}
	const splitBySlug = new Map<string, SplitKey>(),
		dev: T[] = [],
		val: T[] = [];
	for (const arr of byV.values()) {
		const untimed = arr
			.filter((g) => g.timeMs <= 0)
			.sort((a, b) => a.slug.localeCompare(b.slug));
		const timed = arr
			.filter((g) => g.timeMs > 0)
			.sort((a, b) =>
				a.timeMs !== b.timeMs
					? a.timeMs - b.timeMs
					: a.slug.localeCompare(b.slug),
			);
		for (const g of untimed) {
			splitBySlug.set(g.slug, "DEV");
			dev.push(...g.items);
		}
		const cut = Math.floor(timed.length * devRatio);
		timed.forEach((g, i) => {
			const sp: SplitKey = i < cut ? "DEV" : "VAL";
			splitBySlug.set(g.slug, sp);
			if (sp === "DEV") dev.push(...g.items);
			else val.push(...g.items);
		});
	}
	return { dev, val, splitBySlug };
}

export function dedupeAndOrientPrints(
	rawTrades: readonly RawTradeV2[],
	outcomes: readonly string[],
): NormalizedPrint[] {
	const o0 = (outcomes[0] ?? "").trim().toLowerCase();
	const seen = new Set<string>();
	const out: NormalizedPrint[] = [];
	for (const t of rawTrades) {
		const tsSec = Number(t.timestamp ?? 0),
			pxRaw = Number(t.price ?? 0),
			sz = Number(t.size ?? 0);
		if (
			!Number.isFinite(tsSec) ||
			tsSec <= 0 ||
			!Number.isFinite(pxRaw) ||
			pxRaw <= 0 ||
			pxRaw >= 1 ||
			!Number.isFinite(sz) ||
			sz <= 0
		)
			continue;
		const outName = String(t.outcome ?? "")
			.trim()
			.toLowerCase();
		const is1 =
			t.outcome_index === 1 ||
			(t.outcome_index === undefined &&
				o0 !== "" &&
				outName !== "" &&
				outName !== o0);
		const pYes = is1 ? 1 - pxRaw : pxRaw;
		if (pYes <= 0.001 || pYes >= 0.999) continue;
		const rawSide =
			String(t.side ?? "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY";
		const sideYes: "BUY" | "SELL" = is1
			? rawSide === "BUY"
				? "SELL"
				: "BUY"
			: rawSide;
		const tsMs = Math.round(tsSec * 1000);
		const txHash = String(t.transaction_hash ?? "");
		const key = `${txHash}|${tsMs}|${pYes.toFixed(4)}|${sz.toFixed(4)}`;
		if (txHash && seen.has(key)) continue;
		if (txHash) seen.add(key);
		out.push({ tsMs, pYes, size: sz, sideYes, txHash });
	}
	return out.sort((a, b) => a.tsMs - b.tsMs);
}

export function buildCausalBars(
	prints: readonly NormalizedPrint[],
	barMs = 30_000,
): CausalBar[] {
	const buckets = new Map<number, NormalizedPrint[]>();
	for (const p of prints) {
		const b = Math.floor(p.tsMs / barMs) * barMs;
		const a = buckets.get(b);
		if (a) a.push(p);
		else buckets.set(b, [p]);
	}
	return [...buckets.keys()]
		.sort((a, b) => a - b)
		.map((openMs, index) => {
			const list = buckets.get(openMs) as NormalizedPrint[];
			let high = -Infinity,
				low = Infinity,
				vol = 0,
				notional = 0,
				buyVol = 0,
				sellVol = 0;
			for (const p of list) {
				if (p.pYes > high) high = p.pYes;
				if (p.pYes < low) low = p.pYes;
				vol += p.size;
				notional += p.pYes * p.size;
				if (p.sideYes === "BUY") buyVol += p.size;
				else sellVol += p.size;
			}
			const close = list[list.length - 1]?.pYes ?? 0.5;
			return {
				index,
				openMs,
				closeMs: openMs + barMs,
				firstTsMs: list[0]?.tsMs ?? openMs,
				lastTsMs: list[list.length - 1]?.tsMs ?? openMs,
				open: list[0]?.pYes ?? 0.5,
				high,
				low,
				close,
				vwap: vol > EPS ? notional / vol : close,
				buyVol,
				sellVol,
				tradeCount: list.length,
			};
		});
}

const rollingVar = (arr: readonly number[]): number => {
	if (arr.length < 2) return 0;
	const m = arr.reduce((s, x) => s + x, 0) / arr.length;
	return arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length;
};

export function extractCausalPitFeatures(
	bars: readonly CausalBar[],
	endDateMs: number | null,
	prints: readonly NormalizedPrint[] = [],
	cfg: Partial<PricingRegimeConfig> = DEFAULT_PRICING_REGIME_CONFIG,
): BarFeatureRow[] {
	const barClf = createPricingRegimeClassifier(cfg);
	const sfe = createStreamingFeatureEngine({ endDateMs });
	const out: BarFeatureRow[] = [],
		rets: number[] = [],
		jumps: number[] = [];
	let prevLogit: number | null = null,
		prevPrice: number | null = null,
		ewmaMean = 0,
		ewmaVar = 0,
		pIdx = 0;
	for (let i = 0; i < bars.length; i += 1) {
		const bar = bars[i] as CausalBar;
		const barSignal = barClf.observe({
			observedAtMs: bar.closeMs,
			price: bar.close,
		});
		while (
			pIdx < prints.length &&
			(prints[pIdx]?.tsMs as number) <= bar.closeMs
		) {
			const pt = prints[pIdx] as NormalizedPrint;
			sfe.observeTrade({
				observedAtMs: pt.tsMs,
				price: pt.pYes,
				size: pt.size,
				side: pt.sideYes,
			});
			pIdx += 1;
		}
		const ht = bar.close >= 0.04 && bar.close <= 0.96 ? 0.005 : 0.0005;
		const bb = clamp(bar.close - ht, 0.001, 0.997);
		const ba = clamp(Math.max(bb + 2 * ht, bar.close + ht), bb + 0.001, 0.999);
		const sz = Math.max(25, bar.buyVol + bar.sellVol);
		const snapshot = sfe.observeBook(
			{
				observedAtMs: bar.closeMs,
				bestBid: bb,
				bestBidShares: sz,
				bestAsk: ba,
				bestAskShares: sz,
				topBids: null,
				topAsks: null,
			},
			bar.closeMs,
		);
		const snapshotSignal = classifyPricingRegimeFromSnapshot(
			snapshot,
			undefined,
			cfg,
		);
		const x = probToLogit(bar.close);
		let z = 0;
		if (i === 0) ewmaMean = x;
		else {
			if (ewmaVar > 1e-12) z = (x - ewmaMean) / Math.sqrt(ewmaVar);
			const d = x - ewmaMean;
			ewmaMean += 0.1 * d;
			ewmaVar = 0.9 * (ewmaVar + 0.1 * d * d);
		}
		if (prevLogit !== null) rets.push(x - prevLogit);
		jumps.push(
			(prevPrice !== null &&
				Math.abs(bar.close - prevPrice) >= (cfg.jumpThreshold ?? 0.03)) ||
				Math.abs(z) >= 3
				? 1
				: 0,
		);
		prevLogit = x;
		prevPrice = bar.close;
		const sSlice = rets.slice(Math.max(0, rets.length - 5)),
			lSlice = rets.slice(Math.max(0, rets.length - 30));
		const rvShort =
			sSlice.reduce((s, r) => s + r * r, 0) / Math.max(1, sSlice.length);
		const rvLong =
			lSlice.reduce((s, r) => s + r * r, 0) / Math.max(1, lSlice.length);
		const rvRatio = rvLong > 1e-8 ? rvShort / rvLong : 1;
		let bvSum = 0,
			rvTot = 0;
		for (let j = 0; j < lSlice.length; j += 1) {
			const r = lSlice[j] as number;
			rvTot += r * r;
			if (j > 0) bvSum += Math.abs(r) * Math.abs(lSlice[j - 1] as number);
		}
		const bnsJumpRatio =
			lSlice.length >= 2 && rvTot > 1e-18
				? clamp(1 - ((Math.PI / 2) * bvSum) / rvTot, 0, 1)
				: 0;
		const ac = rets.slice(Math.max(0, rets.length - 20));
		let rho1: number | null = null,
			vr5: number | null = null;
		if (ac.length >= 6) {
			const v1 = rollingVar(ac);
			if (v1 > 1e-18) {
				const mr = ac.reduce((s, r) => s + r, 0) / ac.length;
				let cov = 0;
				for (let j = 1; j < ac.length; j += 1)
					cov += ((ac[j] as number) - mr) * ((ac[j - 1] as number) - mr);
				rho1 = clamp(cov / (ac.length - 1) / v1, -1, 1);
				if (ac.length >= 10) {
					const sums: number[] = [];
					for (let j = 0; j <= ac.length - 5; j += 1)
						sums.push(
							(ac[j] as number) +
								(ac[j + 1] as number) +
								(ac[j + 2] as number) +
								(ac[j + 3] as number) +
								(ac[j + 4] as number),
						);
					vr5 = rollingVar(sums) / (5 * v1);
				}
			}
		}
		const ouHalfLifeBars =
			rho1 === null
				? null
				: rho1 <= 0
					? 0
					: rho1 >= 1
						? 100
						: Math.min(100, -Math.LN2 / Math.log(rho1));
		let bv = 0,
			sv = 0;
		for (const tb of bars.slice(Math.max(0, i - 4), i + 1)) {
			bv += tb.buyVol;
			sv += tb.sellVol;
		}
		const jSlice = jumps.slice(Math.max(0, jumps.length - 10));
		out.push({
			index: i,
			closeMs: bar.closeMs,
			price: bar.close,
			barSignal,
			snapshotSignal,
			snapshot,
			rvShort,
			rvLong,
			rvRatio,
			bnsJumpRatio,
			rho1,
			vr5,
			ouHalfLifeBars,
			tfi: bv + sv > EPS ? (bv - sv) / (bv + sv) : 0,
			jumpBurstRate:
				jSlice.reduce((s, v) => s + v, 0) / Math.max(1, jSlice.length),
			hawkesLambda: snapshot.hawkesLambda ?? 0,
			cusumMax: Math.max(snapshot.cusumUp, snapshot.cusumDown),
			timeToExpirySec:
				endDateMs !== null && Number.isFinite(endDateMs)
					? Math.max(0, (endDateMs - bar.closeMs) / 1000)
					: null,
		});
	}
	return out;
}

export function verifyPrefixInvariance(
	bars: readonly CausalBar[],
	cfg: Partial<PricingRegimeConfig> = DEFAULT_PRICING_REGIME_CONFIG,
): { pass: number; total: number } {
	if (bars.length < 18) return { pass: 0, total: 0 };
	const obs: PricingRegimeBarObservation[] = bars.map((b) => ({
		observedAtMs: b.closeMs,
		price: b.close,
	}));
	const full = classifyPricingRegimeSeries(obs, cfg);
	const pts = [
		16,
		Math.floor(bars.length / 2),
		Math.floor((bars.length * 3) / 4),
		bars.length,
	].filter((k, i, a) => k >= 1 && k <= bars.length && a.indexOf(k) === i);
	let pass = 0;
	for (const k of pts) {
		const a = classifyPricingRegimeSeries(obs.slice(0, k), cfg).at(-1);
		const b = full[k - 1];
		if (
			a &&
			b &&
			a.regime === b.regime &&
			a.warmedUp === b.warmedUp &&
			a.trendScore === b.trendScore &&
			a.reversionScore === b.reversionScore &&
			a.shockProb === b.shockProb &&
			a.confidence === b.confidence
		)
			pass += 1;
	}
	return { pass, total: pts.length };
}

export function computeFiveTermMarkout(f: FiveTermFillInput): FiveTermMarkout {
	const t1HalfSpread = f.shares * f.side * (f.midT - f.fillPx);
	const t2Toxicity60s = f.shares * f.side * (f.mid60 - f.midT);
	const m60Usd = t1HalfSpread + t2Toxicity60s;
	const t3aDrift60To300 = f.shares * f.side * (f.mid300 - f.mid60);
	const t3bDrift300ToSettle = f.shares * f.side * (f.ySettle - f.mid300);
	const t3MacroDrift = t3aDrift60To300 + t3bDrift300ToSettle;
	const t4Incentives = f.incentivesUsd;
	const t5Fees = -f.feeUsd;
	const netPnl =
		f.shares * f.side * (f.ySettle - f.fillPx) + f.incentivesUsd - f.feeUsd;
	return {
		t1HalfSpread,
		t2Toxicity60s,
		m60Usd,
		t3aDrift60To300,
		m300Usd: m60Usd + t3aDrift60To300,
		t3bDrift300ToSettle,
		t3MacroDrift,
		t4Incentives,
		t5Fees,
		netPnl,
		reconErr: Math.abs(
			t1HalfSpread +
				t2Toxicity60s +
				t3MacroDrift +
				t4Incentives +
				t5Fees -
				netPnl,
		),
	};
}

const quantile = (sorted: readonly number[], q: number): number => {
	if (sorted.length === 0) return 0;
	const pos = clamp(q, 0, 1) * (sorted.length - 1);
	const lo = Math.floor(pos),
		hi = Math.ceil(pos);
	return (
		(sorted[lo] as number) +
		((sorted[hi] as number) - (sorted[lo] as number)) * (pos - lo)
	);
};

export function fitDevPitCalibration(
	devMarkets: readonly PreparedMarket[],
): PitCalibration {
	const rv: number[] = [],
		r1: number[] = [],
		tf: number[] = [],
		jp: number[] = [];
	for (const m of devMarkets) {
		for (const f of m.features) {
			if (!f.barSignal.warmedUp) continue;
			rv.push(f.rvRatio);
			if (f.rho1 !== null) r1.push(f.rho1);
			tf.push(Math.abs(f.tfi));
			jp.push(f.jumpBurstRate);
		}
	}
	rv.sort((a, b) => a - b);
	r1.sort((a, b) => a - b);
	tf.sort((a, b) => a - b);
	jp.sort((a, b) => a - b);
	const base: PitCalibration = {
		rvRatioQ: rv.length >= 20 ? clamp(quantile(rv, 0.8), 1.2, 5.0) : 2.0,
		rho1Q: r1.length >= 20 ? clamp(quantile(r1, 0.75), 0.1, 0.75) : 0.25,
		tfiQ: tf.length >= 20 ? clamp(quantile(tf, 0.75), 0.35, 0.95) : 0.65,
		jumpQ: jp.length >= 20 ? clamp(quantile(jp, 0.8), 0.1, 0.6) : 0.2,
		skewTicks: 1,
		devSamples: rv.length,
	};
	let bestSkew: 1 | 2 = 1,
		bestM60 = -Infinity;
	for (const sk of [1, 2] as const) {
		const sum = devMarkets.reduce(
			(s, m) =>
				s +
				simulateSingleArm(m, "A3_PR988_RegimeSkew", { ...base, skewTicks: sk })
					.m60Usd,
			0,
		);
		if (sum > bestM60) {
			bestM60 = sum;
			bestSkew = sk;
		}
	}
	return { ...base, skewTicks: bestSkew };
}

function forwardMidAt(
	prints: readonly NormalizedPrint[],
	startIdx: number,
	targetMs: number,
): number | null {
	for (let j = startIdx; j < prints.length; j += 1)
		if ((prints[j] as NormalizedPrint).tsMs >= targetMs)
			return (prints[j] as NormalizedPrint).pYes;
	return null;
}

const emptyArm = (m: PreparedMarket): ArmMarketResult => ({
	eventSlug: m.eventSlug,
	vertical: m.vertical,
	source: m.source,
	fills: 0,
	fwd60Fills: 0,
	fwd300Fills: 0,
	shares: 0,
	t1HalfSpread: 0,
	t2Toxicity60s: 0,
	m60Usd: 0,
	m60CentsSum: 0,
	m60Shares: 0,
	t3aDrift60To300: 0,
	m300CentsSum: 0,
	m300Shares: 0,
	t3bDrift300ToSettle: 0,
	t3MacroDrift: 0,
	t4Incentives: 0,
	t5Fees: 0,
	netPnl: 0,
	maxReconErr: 0,
	regimeFills: {},
});

function recordFill(
	res: ArmMarketResult,
	reg: PricingRegime,
	fill: FiveTermFillInput,
	has60: boolean,
	has300: boolean,
): void {
	const d = computeFiveTermMarkout(fill);
	res.fills += 1;
	res.shares += fill.shares;
	res.t1HalfSpread += d.t1HalfSpread;
	res.t2Toxicity60s += d.t2Toxicity60s;
	res.m60Usd += d.m60Usd;
	if (has60) {
		res.fwd60Fills += 1;
		res.m60CentsSum +=
			fill.side * (fill.mid60 - fill.fillPx) * 100 * fill.shares;
		res.m60Shares += fill.shares;
	}
	res.t3aDrift60To300 += d.t3aDrift60To300;
	if (has300) {
		res.fwd300Fills += 1;
		res.m300CentsSum +=
			fill.side * (fill.mid300 - fill.fillPx) * 100 * fill.shares;
		res.m300Shares += fill.shares;
	}
	res.t3bDrift300ToSettle += d.t3bDrift300ToSettle;
	res.t3MacroDrift += d.t3MacroDrift;
	res.t4Incentives += d.t4Incentives;
	res.t5Fees += d.t5Fees;
	res.netPnl += d.netPnl;
	if (d.reconErr > res.maxReconErr) res.maxReconErr = d.reconErr;
	const b = res.regimeFills[reg] ?? { n: 0, m60Sum: 0, sh: 0, net: 0 };
	b.n += 1;
	if (has60) {
		b.m60Sum += fill.side * (fill.mid60 - fill.fillPx) * 100 * fill.shares;
		b.sh += fill.shares;
	}
	b.net += d.netPnl;
	res.regimeFills[reg] = b;
}

function quoteForArm(
	arm: ArmName,
	f: BarFeatureRow,
	tick: number,
	c: PitCalibration,
): { bid: number | null; ask: number | null; taker: 1 | -1 | 0 } {
	const p = f.price,
		b0 = snapToTick(p - tick, tick, "floor"),
		a0 = snapToTick(p + tick, tick, "ceil"),
		none = { bid: null, ask: null, taker: 0 as const };
	const sig = f.barSignal;
	if (arm === "A0_StaticMM")
		return p < 0.05 || p > 0.95 ? none : { bid: b0, ask: a0, taker: 0 };
	if (arm === "A1_PR988_BarFreeze")
		return !sig.warmedUp || sig.regime !== "stationary_chop"
			? none
			: { bid: b0, ask: a0, taker: 0 };
	if (arm === "A2_PR988_SnapshotFreeze")
		return isPricingRegimeToxic(f.snapshotSignal)
			? none
			: { bid: b0, ask: a0, taker: 0 };
	if (arm === "A3_PR988_RegimeSkew") {
		if (
			!sig.warmedUp ||
			sig.regime === "one_way_blowout" ||
			sig.regime === "post_shock_overshoot"
		)
			return none;
		if (sig.regime === "stationary_chop") return { bid: b0, ask: a0, taker: 0 };
		const sk = c.skewTicks * tick;
		return {
			bid: sig.trendScore < 0 ? snapToTick(p - tick - sk, tick, "floor") : b0,
			ask: sig.trendScore > 0 ? snapToTick(p + tick + sk, tick, "ceil") : a0,
			taker: 0,
		};
	}
	if (arm === "A4_PIT_CompositeFreeze") {
		if (
			!sig.warmedUp ||
			p < 0.2 ||
			p > 0.8 ||
			Math.abs(sig.trendScore) >= 0.35 ||
			f.rvRatio >= c.rvRatioQ ||
			(f.rho1 !== null && f.rho1 >= c.rho1Q) ||
			Math.abs(f.tfi) >= c.tfiQ ||
			f.jumpBurstRate >= c.jumpQ
		)
			return none;
		return { bid: b0, ask: a0, taker: 0 };
	}
	if (arm === "A5_PIT_RegimeSkew") {
		if (
			!sig.warmedUp ||
			p < 0.2 ||
			p > 0.8 ||
			sig.regime === "one_way_blowout" ||
			f.jumpBurstRate >= c.jumpQ
		)
			return none;
		const press = sig.trendScore + 0.5 * f.tfi,
			vm = f.rvRatio >= c.rvRatioQ ? 2 : 1;
		return {
			bid: snapToTick(
				p - tick - (press < -0.15 ? vm * tick : 0),
				tick,
				"floor",
			),
			ask: snapToTick(p + tick + (press > 0.15 ? vm * tick : 0), tick, "ceil"),
			taker: 0,
		};
	}
	if (arm === "A6_VolJumpFreezeOnly")
		return !sig.warmedUp ||
			p < 0.05 ||
			p > 0.95 ||
			sig.shockProb >= 0.55 ||
			f.rvRatio >= c.rvRatioQ
			? none
			: { bid: b0, ask: a0, taker: 0 };
	if (
		sig.warmedUp &&
		(sig.regime === "momentum_continuation" ||
			sig.regime === "lead_flip_inflection") &&
		Math.abs(sig.trendScore) >= 0.2 &&
		p >= 0.08 &&
		p <= 0.92
	) {
		return { bid: null, ask: null, taker: sig.trendScore > 0 ? 1 : -1 };
	}
	return none;
}

export function simulateSingleArm(
	m: PreparedMarket,
	arm: ArmName,
	calib: PitCalibration,
): ArmMarketResult {
	const res = emptyArm(m),
		{ bars, features: feats, prints, winnerYes: ySettle } = m;
	if (bars.length < 2 || prints.length < 2) return res;
	const invCap = 10;
	let netInv = 0,
		lastBuy = -10,
		lastSell = -10,
		pPtr = 0;
	for (let i = 0; i < bars.length - 1; i += 1) {
		const f = feats[i] as BarFeatureRow,
			placedAt = (bars[i] as CausalBar).closeMs,
			next = bars[i + 1] as CausalBar;
		const tick = effectiveTickSize(f.price, m.mts, m.hasInteriorSubCent);
		const qs = quoteForArm(arm, f, tick, calib);
		while (pPtr < prints.length && (prints[pPtr]?.tsMs as number) < next.openMs)
			pPtr += 1;
		if (qs.taker !== 0 && i > lastBuy + 1 && i > lastSell + 1) {
			const dir = qs.taker,
				exec = prints[pPtr];
			if (
				exec &&
				((dir === 1 && netInv < invCap) || (dir === -1 && netInv > -invCap)) &&
				exec.tsMs <= next.closeMs &&
				exec.tsMs >= placedAt + 1_000
			) {
				const q = Math.min(5, exec.size);
				const fillPx =
					dir === 1
						? snapToTick(exec.pYes + tick, tick, "ceil")
						: snapToTick(exec.pYes - tick, tick, "floor");
				const feeUsd = computeTakerFee(
					q,
					dir === 1 ? fillPx : 1 - fillPx,
					m.fd,
				);
				const f60 = forwardMidAt(prints, pPtr + 1, exec.tsMs + 60_000),
					f300 = forwardMidAt(prints, pPtr + 1, exec.tsMs + 300_000);
				netInv += dir * q;
				if (dir === 1) lastBuy = i + 1;
				else lastSell = i + 1;
				recordFill(
					res,
					f.barSignal.regime,
					{
						side: dir,
						shares: q,
						fillPx,
						midT: exec.pYes,
						mid60: f60 ?? ySettle,
						mid300: f300 ?? ySettle,
						ySettle,
						incentivesUsd: 0,
						feeUsd,
					},
					f60 !== null,
					f300 !== null,
				);
			}
			continue;
		}
		let fb = false,
			fs = false;
		for (let j = pPtr; j < prints.length; j += 1) {
			const pt = prints[j] as NormalizedPrint;
			if (pt.tsMs > next.closeMs) break;
			if (pt.tsMs < placedAt + 1_000) continue;
			if (
				!fb &&
				i + 1 > lastBuy &&
				qs.bid !== null &&
				netInv < invCap &&
				pt.pYes < qs.bid - EPS
			) {
				const q = Math.min(5, pt.size, invCap - netInv);
				if (q > 0.05) {
					const f60 = forwardMidAt(prints, j + 1, pt.tsMs + 60_000),
						f300 = forwardMidAt(prints, j + 1, pt.tsMs + 300_000);
					netInv += q;
					lastBuy = i + 1;
					fb = true;
					recordFill(
						res,
						f.barSignal.regime,
						{
							side: 1,
							shares: q,
							fillPx: qs.bid,
							midT: f.price,
							mid60: f60 ?? ySettle,
							mid300: f300 ?? ySettle,
							ySettle,
							incentivesUsd: 0,
							feeUsd: 0,
						},
						f60 !== null,
						f300 !== null,
					);
				}
			}
			if (
				!fs &&
				i + 1 > lastSell &&
				qs.ask !== null &&
				netInv > -invCap &&
				pt.pYes > qs.ask + EPS
			) {
				const q = Math.min(5, pt.size, invCap + netInv);
				if (q > 0.05) {
					const f60 = forwardMidAt(prints, j + 1, pt.tsMs + 60_000),
						f300 = forwardMidAt(prints, j + 1, pt.tsMs + 300_000);
					netInv -= q;
					lastSell = i + 1;
					fs = true;
					recordFill(
						res,
						f.barSignal.regime,
						{
							side: -1,
							shares: q,
							fillPx: qs.ask,
							midT: f.price,
							mid60: f60 ?? ySettle,
							mid300: f300 ?? ySettle,
							ySettle,
							incentivesUsd: 0,
							feeUsd: 0,
						},
						f60 !== null,
						f300 !== null,
					);
				}
			}
			if (fb && fs) break;
		}
	}
	return res;
}

export function simulatePolicyArmsOnMarket(
	m: PreparedMarket,
	calib: PitCalibration,
): Record<ArmName, ArmMarketResult> {
	const out = {} as Record<ArmName, ArmMarketResult>;
	for (const arm of ARM_NAMES) out[arm] = simulateSingleArm(m, arm, calib);
	return out;
}

export function analyzeCatalogBacktestComparison(
	runs: readonly CatalogRunLike[],
) {
	const pairs: Array<Record<string, unknown>> = [];
	const pCN = new Map<string, number>(),
		pFN = new Map<string, number>(),
		pCAN = new Map<string, number>(),
		pFAN = new Map<string, number>(),
		pCM = new Map<string, number>(),
		pFM = new Map<string, number>(),
		pCMC = new Map<string, number>(),
		pFMC = new Map<string, number>();
	for (const run of runs) {
		if (run.status !== "done" || !run.summary?.catalogArms) continue;
		const bootId = String(run.summary.bootId ?? "unknown");
		assertNonLockboxBoot(bootId);
		const algo = String(
			run.summary.algorithmId ??
				run.manifest?.algorithmId ??
				"poly.market-maker.two-sided",
		);
		const arms = run.summary.catalogArms;
		for (let i = 0; i < arms.length; i += 1) {
			const frz = arms[i] as CatalogRunArm;
			if (!frz.spec.includes("regimeFreezeEnabled=true")) continue;
			const target = frz.spec
				.replace(/,regimeFreezeEnabled=true/g, "")
				.replace(/^regimeFreezeEnabled=true,?/g, "");
			const ctrl = arms.find((a) => a.spec === target);
			if (!ctrl) continue;
			const c2e = new Map<string, string>();
			for (const mk of [...(ctrl.markets ?? []), ...(frz.markets ?? [])])
				c2e.set(mk.conditionId, canonicalEventSlug(mk.eventSlug));
			const agg = (arm: CatalogRunArm) => {
				const evNet = new Map<string, number>(),
					evAllNet = new Map<string, number>(),
					evM60 = new Map<string, number>(),
					evM60Sh = new Map<string, number>(),
					evM60CSum = new Map<string, number>(),
					settledCids = new Set<string>();
				let m60Usd = 0,
					sM60Usd = 0,
					d60300 = 0,
					sD60300 = 0,
					m60S = 0,
					m60C = 0,
					m300S = 0,
					m300C = 0,
					sNet = 0,
					missingM60Fills = 0,
					missingM300Fills = 0;
				for (const mk of arm.markets ?? []) {
					const ev = canonicalEventSlug(mk.eventSlug),
						net = Number(mk.netUsdc ?? 0);
					evAllNet.set(ev, (evAllNet.get(ev) ?? 0) + net);
					if (mk.settled) {
						sNet += net;
						settledCids.add(mk.conditionId);
						evNet.set(ev, (evNet.get(ev) ?? 0) + net);
					}
				}
				for (const fl of arm.fills ?? []) {
					const ev = c2e.get(fl.conditionId) ?? fl.conditionId;
					const isSettled = settledCids.has(fl.conditionId);
					const hasM60 =
						typeof fl.markout60sCents === "number" &&
						Number.isFinite(fl.markout60sCents);
					const hasM300 =
						typeof fl.markout300sCents === "number" &&
						Number.isFinite(fl.markout300sCents);
					if (hasM60) {
						const m60Val = fl.markout60sCents as number;
						const v = (m60Val / 100) * fl.shares;
						m60Usd += v;
						if (isSettled) sM60Usd += v;
						m60C += m60Val * fl.shares;
						m60S += fl.shares;
						evM60.set(ev, (evM60.get(ev) ?? 0) + v);
						evM60Sh.set(ev, (evM60Sh.get(ev) ?? 0) + fl.shares);
						evM60CSum.set(ev, (evM60CSum.get(ev) ?? 0) + m60Val * fl.shares);
					} else {
						missingM60Fills += 1;
					}
					if (hasM300) {
						const m300Val = fl.markout300sCents as number;
						m300C += m300Val * fl.shares;
						m300S += fl.shares;
						if (hasM60) {
							const dv =
								((m300Val - (fl.markout60sCents as number)) / 100) * fl.shares;
							d60300 += dv;
							if (isSettled) sD60300 += dv;
						}
					} else {
						missingM300Fills += 1;
					}
				}
				const evM60C = new Map<string, number>();
				for (const [ev, sh] of evM60Sh.entries())
					if (sh > EPS) evM60C.set(ev, (evM60CSum.get(ev) ?? 0) / sh);
				return {
					evNet,
					evAllNet,
					evM60,
					evM60C,
					m60Usd,
					d60300,
					settledResidualPlugUsd:
						sNet + Number(arm.feesUsdc ?? 0) - (sM60Usd + sD60300),
					missingM60Fills,
					missingM300Fills,
					m60C: m60S > EPS ? m60C / m60S : (arm.markout60sMeanCents ?? null),
					m300C:
						m300S > EPS ? m300C / m300S : (arm.markout300sMeanCents ?? null),
				};
			};
			const cs = agg(ctrl),
				fs = agg(frz);
			const active = [
				...new Set([
					...cs.evNet.keys(),
					...fs.evNet.keys(),
					...cs.evAllNet.keys(),
					...fs.evAllNet.keys(),
				]),
			]
				.sort()
				.filter(
					(e) =>
						Math.abs(cs.evNet.get(e) ?? 0) > EPS ||
						Math.abs(fs.evNet.get(e) ?? 0) > EPS ||
						Math.abs(cs.evAllNet.get(e) ?? 0) > EPS ||
						Math.abs(fs.evAllNet.get(e) ?? 0) > EPS ||
						Math.abs(cs.evM60.get(e) ?? 0) > EPS ||
						Math.abs(fs.evM60.get(e) ?? 0) > EPS,
				);
			const commonM60 = active.filter(
				(e) => cs.evM60C.has(e) && fs.evM60C.has(e),
			);
			const cAN = new Map(active.map((e) => [e, cs.evNet.get(e) ?? 0])),
				fAN = new Map(active.map((e) => [e, fs.evNet.get(e) ?? 0]));
			const cAAN = new Map(active.map((e) => [e, cs.evAllNet.get(e) ?? 0])),
				fAAN = new Map(active.map((e) => [e, fs.evAllNet.get(e) ?? 0]));
			const cAM = new Map(active.map((e) => [e, cs.evM60.get(e) ?? 0])),
				fAM = new Map(active.map((e) => [e, fs.evM60.get(e) ?? 0]));
			const cAMC = new Map(
					commonM60.map((e) => [e, cs.evM60C.get(e) as number]),
				),
				fAMC = new Map(commonM60.map((e) => [e, fs.evM60C.get(e) as number]));
			for (const e of active) {
				const pk = `${run.runId}:${i}:${e}`;
				pCN.set(pk, cAN.get(e) ?? 0);
				pFN.set(pk, fAN.get(e) ?? 0);
				pCAN.set(pk, cAAN.get(e) ?? 0);
				pFAN.set(pk, fAAN.get(e) ?? 0);
				pCM.set(pk, cAM.get(e) ?? 0);
				pFM.set(pk, fAM.get(e) ?? 0);
			}
			for (const e of commonM60) {
				const pk = `${run.runId}:${i}:${e}`;
				pCMC.set(pk, cAMC.get(e) as number);
				pFMC.set(pk, fAMC.get(e) as number);
			}
			const rf: Record<string, number> = {};
			for (const [k, v] of Object.entries(frz.refusedByReason ?? {}))
				if (k.startsWith("regime_freeze")) rf[k] = v;
			const pairedM60CDiff = pairedEventDiffStats(
				fAMC,
				cAMC,
				Math.max(1, runs.length),
			);
			pairs.push({
				runId: run.runId,
				bootId,
				algorithmId: algo,
				ctrlSpec: ctrl.spec,
				freezeSpec: frz.spec,
				nActiveEvents: active.length,
				nCommonM60: commonM60.length,
				ctrlFills: ctrl.fillsCount,
				freezeFills: frz.fillsCount,
				ctrlMissingM60Fills: cs.missingM60Fills,
				freezeMissingM60Fills: fs.missingM60Fills,
				ctrlMissingM300Fills: cs.missingM300Fills,
				freezeMissingM300Fills: fs.missingM300Fills,
				ctrlNetUsd: r4(ctrl.settledNetUsdc),
				freezeNetUsd: r4(frz.settledNetUsdc),
				ctrlM60C: cs.m60C !== null ? r4(cs.m60C) : null,
				freezeM60C: fs.m60C !== null ? r4(fs.m60C) : null,
				ctrlM60Usd: r4(cs.m60Usd),
				freezeM60Usd: r4(fs.m60Usd),
				ctrlM300C: cs.m300C !== null ? r4(cs.m300C) : null,
				freezeM300C: fs.m300C !== null ? r4(fs.m300C) : null,
				ctrlD60To300Usd: r4(cs.d60300),
				freezeD60To300Usd: r4(fs.d60300),
				ctrlD300ToSettleUsd: r4(cs.settledResidualPlugUsd),
				freezeD300ToSettleUsd: r4(fs.settledResidualPlugUsd),
				ctrlFeesUsd: r4(ctrl.feesUsdc),
				freezeFeesUsd: r4(frz.feesUsdc),
				pairedNetDiff: pairedEventDiffStats(fAN, cAN, Math.max(1, runs.length)),
				pairedAllNetDiff: pairedEventDiffStats(
					fAAN,
					cAAN,
					Math.max(1, runs.length),
				),
				pairedM60UsdDiff: pairedEventDiffStats(
					fAM,
					cAM,
					Math.max(1, runs.length),
				),
				dM60C: pairedM60CDiff.meanDiff,
				tDM60C: pairedM60CDiff.tStat,
				pairedM60CDiff,
				regimeFreezeCounts: rf,
			});
		}
	}
	const cNet = pairs.reduce((s, p) => s + Number(p.ctrlNetUsd), 0),
		fNet = pairs.reduce((s, p) => s + Number(p.freezeNetUsd), 0);
	const cM = pairs.reduce((s, p) => s + Number(p.ctrlM60Usd), 0),
		fM = pairs.reduce((s, p) => s + Number(p.freezeM60Usd), 0);
	const pooledM60C = pairedEventDiffStats(
		pFMC,
		pCMC,
		Math.max(1, pairs.length),
	);
	return {
		runsAnalyzed: runs.length,
		pairs,
		pooled: {
			nActiveEvents: pCN.size,
			nCommonM60: pCMC.size,
			nTotalPairs: pairs.length,
			ctrlNetUsd: r4(cNet),
			freezeNetUsd: r4(fNet),
			ctrlM60Usd: r4(cM),
			freezeM60Usd: r4(fM),
			m60UsdReductionPct:
				cM < -EPS ? r4(((fM - cM) / Math.abs(cM)) * 100) : null,
			pairedNetDiff: pairedEventDiffStats(pFN, pCN, Math.max(1, pairs.length)),
			pairedAllNetDiff: pairedEventDiffStats(
				pFAN,
				pCAN,
				Math.max(1, pairs.length),
			),
			pairedM60UsdDiff: pairedEventDiffStats(
				pFM,
				pCM,
				Math.max(1, pairs.length),
			),
			dM60C: pooledM60C.meanDiff,
			tDM60C: pooledM60C.tStat,
			pairedM60CDiff: pooledM60C,
		},
	};
}

function summarizeSplitArms(
	markets: readonly PreparedMarket[],
	resultsByMarket: ReadonlyMap<string, Record<ArmName, ArmMarketResult>>,
) {
	const evMaps = {} as Record<
		ArmName,
		{
			net: Map<string, number>;
			m60Usd: Map<string, number>;
			m60Sh: Map<string, number>;
			m60CSum: Map<string, number>;
		}
	>;
	const totals = {} as Record<ArmName, ArmMarketResult>;
	const vert: Record<
		string,
		Record<string, { n: number; m60: number; sh: number; net: number }>
	> = {};
	const stub: PreparedMarket = {
		conditionId: "",
		eventSlug: "",
		vertical: "sports",
		source: "r2_preview",
		bootId: null,
		negRisk: false,
		eventTimeMs: 0,
		endDateMs: null,
		winnerYes: 0,
		fd: null,
		mts: 0.01,
		hasInteriorSubCent: false,
		truncated: false,
		prints: [],
		bars: [],
		features: [],
	};
	for (const arm of ARM_NAMES) {
		evMaps[arm] = {
			net: new Map(),
			m60Usd: new Map(),
			m60Sh: new Map(),
			m60CSum: new Map(),
		};
		totals[arm] = emptyArm(stub);
	}
	for (const m of markets) {
		const ev = canonicalEventSlug(m.eventSlug),
			ar = resultsByMarket.get(m.conditionId);
		if (!ar) continue;
		for (const arm of ARM_NAMES) {
			const r = ar[arm],
				em = evMaps[arm],
				t = totals[arm];
			em.net.set(ev, (em.net.get(ev) ?? 0) + r.netPnl);
			em.m60Usd.set(ev, (em.m60Usd.get(ev) ?? 0) + r.m60Usd);
			if (r.m60Shares > EPS) {
				em.m60Sh.set(ev, (em.m60Sh.get(ev) ?? 0) + r.m60Shares);
				em.m60CSum.set(ev, (em.m60CSum.get(ev) ?? 0) + r.m60CentsSum);
			}
			t.fills += r.fills;
			t.fwd60Fills += r.fwd60Fills;
			t.fwd300Fills += r.fwd300Fills;
			t.shares += r.shares;
			t.t1HalfSpread += r.t1HalfSpread;
			t.t2Toxicity60s += r.t2Toxicity60s;
			t.m60Usd += r.m60Usd;
			t.m60CentsSum += r.m60CentsSum;
			t.m60Shares += r.m60Shares;
			t.t3aDrift60To300 += r.t3aDrift60To300;
			t.m300CentsSum += r.m300CentsSum;
			t.m300Shares += r.m300Shares;
			t.t3bDrift300ToSettle += r.t3bDrift300ToSettle;
			t.t3MacroDrift += r.t3MacroDrift;
			t.t4Incentives += r.t4Incentives;
			t.t5Fees += r.t5Fees;
			t.netPnl += r.netPnl;
			if (r.maxReconErr > t.maxReconErr) t.maxReconErr = r.maxReconErr;
			for (const [reg, bv] of Object.entries(r.regimeFills)) {
				const pk = reg as PricingRegime,
					dst = t.regimeFills[pk] ?? { n: 0, m60Sum: 0, sh: 0, net: 0 };
				dst.n += bv.n;
				dst.m60Sum += bv.m60Sum;
				dst.sh += bv.sh;
				dst.net += bv.net;
				t.regimeFills[pk] = dst;
			}
			if (
				arm === "A0_StaticMM" ||
				arm === "A1_PR988_BarFreeze" ||
				arm === "A4_PIT_CompositeFreeze"
			) {
				vert[arm] = vert[arm] ?? {};
				const vb = vert[arm][m.vertical] ?? { n: 0, m60: 0, sh: 0, net: 0 };
				vb.n += r.fills;
				vb.m60 += r.m60CentsSum;
				vb.sh += r.m60Shares;
				vb.net += r.netPnl;
				vert[arm][m.vertical] = vb;
			}
		}
	}
	const cN = evMaps.A0_StaticMM.net,
		cM = evMaps.A0_StaticMM.m60Usd,
		cMSh = evMaps.A0_StaticMM.m60Sh,
		cMCS = evMaps.A0_StaticMM.m60CSum;
	const cMC = new Map<string, number>();
	for (const [ev, sh] of cMSh.entries())
		if (sh > EPS) cMC.set(ev, (cMCS.get(ev) ?? 0) / sh);
	const table = ARM_NAMES.map((arm) => {
		const t = totals[arm],
			em = evMaps[arm],
			sn = eventClusteredStats([...em.net.values()], PRE_REGISTERED_TRIALS);
		const dn = pairedEventDiffStats(em.net, cN, PRE_REGISTERED_TRIALS),
			dm = pairedEventDiffStats(em.m60Usd, cM, PRE_REGISTERED_TRIALS);
		const aMC = new Map<string, number>(),
			cCommon = new Map<string, number>();
		for (const [ev, sh] of em.m60Sh.entries()) {
			if (sh > EPS && cMC.has(ev)) {
				aMC.set(ev, (em.m60CSum.get(ev) ?? 0) / sh);
				cCommon.set(ev, cMC.get(ev) as number);
			}
		}
		const dmc = pairedEventDiffStats(aMC, cCommon, PRE_REGISTERED_TRIALS);
		return {
			arm,
			ev: sn.n,
			fills: t.fills,
			t1: r4(t.t1HalfSpread),
			t2: r4(t.t2Toxicity60s),
			m60Usd: r4(t.m60Usd),
			m60C: t.m60Shares > EPS ? r4(t.m60CentsSum / t.m60Shares) : 0,
			t3a: r4(t.t3aDrift60To300),
			m300C: t.m300Shares > EPS ? r4(t.m300CentsSum / t.m300Shares) : 0,
			t3b: r4(t.t3bDrift300ToSettle),
			t4: r4(t.t4Incentives),
			t5: r4(t.t5Fees),
			net: r4(t.netPnl),
			tNet: sn.tStat,
			tBonf: sn.tBonf,
			dsr: sn.dsr,
			ex3: sn.exTop3,
			h1: sn.h1,
			h2: sn.h2,
			dNetEv: dn.meanDiff,
			tDNet: dn.tStat,
			dM60Ev: dm.meanDiff,
			tDM60: dm.tStat,
			nCommonM60: dmc.n,
			dM60C: dmc.meanDiff,
			tDM60C: dmc.tStat,
			reconErr: t.maxReconErr,
		};
	});
	const regimeMatrix = Object.entries(totals.A0_StaticMM.regimeFills).map(
		([reg, bv]) => ({
			reg,
			n: bv.n,
			m60C: bv.sh > EPS ? r4(bv.m60Sum / bv.sh) : 0,
			net: r4(bv.net),
		}),
	);
	const byVert: Record<
		string,
		Record<string, { n: number; m60C: number; net: number }>
	> = {};
	for (const [arm, vm] of Object.entries(vert)) {
		byVert[arm] = {};
		for (const [v, b] of Object.entries(vm))
			byVert[arm][v] = {
				n: b.n,
				m60C: b.sh > EPS ? r4(b.m60 / b.sh) : 0,
				net: r4(b.net),
			};
	}
	return { table, regimeMatrix, byVert };
}

function computeFeatureDiagnostics(markets: readonly PreparedMarket[]) {
	const feats: Array<{
		key: string;
		vals: Array<{ x: number; adv60: number }>;
	}> = [
		{ key: "absTrend", vals: [] },
		{ key: "rvRatio", vals: [] },
		{ key: "rho1", vals: [] },
		{ key: "absTfi", vals: [] },
		{ key: "jumpBurst", vals: [] },
		{ key: "shockProb", vals: [] },
	];
	for (const m of markets) {
		for (let i = 0; i < m.bars.length - 1; i += 1) {
			const f = m.features[i] as BarFeatureRow;
			if (!f.barSignal.warmedUp) continue;
			let fwd: number | null = null;
			for (let j = i + 1; j < m.bars.length; j += 1)
				if ((m.bars[j] as CausalBar).closeMs >= f.closeMs + 60_000) {
					fwd = (m.bars[j] as CausalBar).close;
					break;
				}
			if (fwd === null) continue;
			const adv = Math.abs(fwd - f.price) * 100;
			feats[0]?.vals.push({ x: Math.abs(f.barSignal.trendScore), adv60: adv });
			feats[1]?.vals.push({ x: f.rvRatio, adv60: adv });
			if (f.rho1 !== null) feats[2]?.vals.push({ x: f.rho1, adv60: adv });
			feats[3]?.vals.push({ x: Math.abs(f.tfi), adv60: adv });
			feats[4]?.vals.push({ x: f.jumpBurstRate, adv60: adv });
			feats[5]?.vals.push({ x: f.barSignal.shockProb, adv60: adv });
		}
	}
	return feats.map(({ key, vals }) => {
		if (vals.length < 10)
			return { key, n: vals.length, q1C: 0, q5C: 0, spreadC: 0 };
		const sorted = [...vals].sort((a, b) => a.x - b.x),
			qL = Math.max(1, Math.floor(sorted.length / 5));
		const q1 = sorted.slice(0, qL).reduce((s, r) => s + r.adv60, 0) / qL;
		const q5 =
			sorted.slice(sorted.length - qL).reduce((s, r) => s + r.adv60, 0) / qL;
		return {
			key,
			n: sorted.length,
			q1C: r4(q1),
			q5C: r4(q5),
			spreadC: r4(q5 - q1),
		};
	});
}

export function evaluateCohort(
	markets: readonly PreparedMarket[],
	mode: string,
	extra: Record<string, unknown>,
) {
	let prefixPass = 0,
		prefixTotal = 0;
	for (let i = 0; i < Math.min(20, markets.length); i += 1) {
		const chk = verifyPrefixInvariance((markets[i] as PreparedMarket).bars);
		prefixPass += chk.pass;
		prefixTotal += chk.total;
	}
	const { dev, val, splitBySlug } = assignStratifiedChronologicalSplits(
		markets,
		0.6,
	);
	for (const m of markets)
		m.split = splitBySlug.get(canonicalEventSlug(m.eventSlug));
	const calib = fitDevPitCalibration(dev);
	const results = new Map<string, Record<ArmName, ArmMarketResult>>();
	let maxReconErr = 0;
	for (const m of markets) {
		const r = simulatePolicyArmsOnMarket(m, calib);
		results.set(m.conditionId, r);
		for (const arm of ARM_NAMES)
			if (r[arm].maxReconErr > maxReconErr) maxReconErr = r[arm].maxReconErr;
	}
	const devSum = summarizeSplitArms(dev, results),
		valSum = summarizeSplitArms(val, results);
	const r2Val = val.filter((m) => m.source === "r2_preview");
	const tBonf = bonferroniThreshold(PRE_REGISTERED_TRIALS, true);
	const defensiveArms = valSum.table.filter(
		(r) => r.arm !== "A0_StaticMM" && r.arm !== "A7_TakerMomentumRide",
	);
	const m60DollarBleedPass = defensiveArms.some(
		(r) => r.dM60Ev > 0 && r.tDM60 >= tBonf,
	);
	const m60PerSharePass = defensiveArms.some(
		(r) => r.dM60C > 0 && r.tDM60C >= tBonf,
	);
	const bestPosVal = valSum.table.some(
		(r) =>
			r.net > 0 && r.tNet >= Math.max(3.0, tBonf) && r.dsr >= 0.95 && r.ex3 > 0,
	);
	const devEv = new Set(dev.map((m) => canonicalEventSlug(m.eventSlug))),
		valEv = new Set(val.map((m) => canonicalEventSlug(m.eventSlug)));
	let devValOverlap = 0;
	for (const e of devEv) if (valEv.has(e)) devValOverlap += 1;
	const vertCounts: Record<VerticalKey, number> = {
			sports: 0,
			crypto: 0,
			weather: 0,
			negrisk: 0,
		},
		uniq = new Set<string>();
	for (const m of markets) {
		const ev = canonicalEventSlug(m.eventSlug);
		if (!uniq.has(ev)) {
			uniq.add(ev);
			vertCounts[m.vertical] += 1;
		}
	}
	const sourceCounts = {
		r2PreviewEvents: new Set(
			markets
				.filter((m) => m.source === "r2_preview")
				.map((m) => canonicalEventSlug(m.eventSlug)),
		).size,
		gammaSupplementEvents: new Set(
			markets
				.filter((m) => m.source === "gamma_supplement")
				.map((m) => canonicalEventSlug(m.eventSlug)),
		).size,
	};
	const lastPairs = markets
		.filter((m) => m.prints.length > 0)
		.map((m) => ({
			lastP: (m.prints[m.prints.length - 1] as NormalizedPrint).pYes,
			firstP: (m.prints[0] as NormalizedPrint).pYes,
			y: m.winnerYes,
		}));
	const nPol = Math.max(1, lastPairs.length);
	const meanLast = lastPairs.reduce((s, r) => s + r.lastP, 0) / nPol;
	const meanFirst = lastPairs.reduce((s, r) => s + r.firstP, 0) / nPol;
	const meanY = lastPairs.reduce((s, r) => s + r.y, 0) / nPol;
	const brierLast =
		lastPairs.reduce((s, r) => s + (r.lastP - r.y) ** 2, 0) / nPol;
	let covLY = 0;
	let varL = 0;
	let varY = 0;
	for (const r of lastPairs) {
		const dl = r.lastP - meanLast;
		const dy = r.y - meanY;
		covLY += dl * dy;
		varL += dl * dl;
		varY += dy * dy;
	}
	const pearsonLastY =
		varL > 1e-12 && varY > 1e-12 ? covLY / Math.sqrt(varL * varY) : 0;
	return {
		mode,
		generatedAt: new Date().toISOString(),
		preRegisteredTrials: PRE_REGISTERED_TRIALS,
		tBonf: r4(tBonf),
		nEvents: uniq.size,
		nMarkets: markets.length,
		devEvents: devEv.size,
		valEvents: valEv.size,
		devValOverlap,
		lockboxEvents: 0,
		vertCounts,
		sourceCounts,
		prefixPass,
		prefixTotal,
		fiveTermReconMaxErr: maxReconErr,
		polarityAudit: {
			n: lastPairs.length,
			meanFirstPrint: r4(meanFirst),
			meanLastPrint: r4(meanLast),
			actualYesWinRate: r4(meanY),
			brierLast: r4(brierLast),
			pearsonLastY: r4(pearsonLastY),
			ok: lastPairs.length === 0 || (pearsonLastY > 0.5 && brierLast < 0.25),
		},
		devCalib: {
			rvRatioQ: r4(calib.rvRatioQ),
			rho1Q: r4(calib.rho1Q),
			tfiQ: r4(calib.tfiQ),
			jumpQ: r4(calib.jumpQ),
			skewTicks: calib.skewTicks,
			devSamples: calib.devSamples,
		},
		dev: devSum.table,
		val: valSum.table,
		r2Val: r2Val.length > 0 ? summarizeSplitArms(r2Val, results).table : [],
		valRegimeA0: valSum.regimeMatrix,
		valByVert: valSum.byVert,
		valFeatDiag: computeFeatureDiagnostics(val),
		verdicts: {
			m60DollarBleedReductionSignificant: m60DollarBleedPass ? "PASS" : "FAIL",
			m60PerShareImprovementSignificant: m60PerSharePass ? "PASS" : "FAIL",
			positivePitOosEv: bestPosVal ? "PASS" : "FAIL",
			liveCapitalGate: bestPosVal ? "UNPROVEN" : "BLOCK RELEASE",
			r2PowerAtLeast100: sourceCounts.r2PreviewEvents >= 100 ? "PASS" : "FAIL",
		},
		...extra,
	};
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function buildFixtureMarkets(count = 120): PreparedMarket[] {
	const rng = mulberry32(5041),
		verts: VerticalKey[] = ["sports", "crypto", "weather", "negrisk"],
		baseMs = Date.parse("2026-12-20T00:00:00Z");
	return Array.from({ length: count }, (_, i) => {
		const v = verts[i % 4] as VerticalKey,
			eventTimeMs = baseMs + i * 3_600_000,
			winnerYes: 0 | 1 = rng() > 0.5 ? 1 : 0;
		let p = 0.45 + rng() * 0.1,
			t = eventTimeMs;
		const prints: NormalizedPrint[] = Array.from({ length: 140 }, (_, k) => {
			p = clamp(
				p +
					(k > 70 ? (winnerYes === 1 ? 0.004 : -0.004) : 0) +
					(k === 55 || k === 95 ? (rng() > 0.5 ? 0.05 : -0.05) : 0) +
					(rng() - 0.5) * 0.025,
				0.05,
				0.95,
			);
			t += 15_000;
			return {
				tsMs: t,
				pYes: p,
				size: 3 + rng() * 12,
				sideYes: rng() > 0.5 ? "BUY" : "SELL",
				txHash: `fx-${i}-${k}`,
			};
		});
		const bars = buildCausalBars(prints, 30_000);
		return {
			conditionId: `0xfix${String(i).padStart(4, "0")}`,
			eventSlug: `fixture-${v}-${String(i).padStart(3, "0")}`,
			vertical: v,
			source: i % 2 === 0 ? "r2_preview" : "gamma_supplement",
			bootId: i % 2 === 0 ? "719b0c7712ee" : null,
			negRisk: v === "weather" || v === "negrisk",
			eventTimeMs,
			endDateMs: eventTimeMs + 3_000_000,
			winnerYes,
			fd: { r: v === "sports" ? 0.05 : 0.01, e: 1, to: true },
			mts: 0.01,
			hasInteriorSubCent: false,
			truncated: false,
			prints,
			bars,
			features: extractCausalPitFeatures(bars, eventTimeMs + 3_000_000, prints),
		};
	});
}

async function fetchJson<T>(
	url: string,
	timeoutMs = 10_000,
): Promise<T | null> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const ctrl = new AbortController(),
			timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			const res = await fetch(url, {
				signal: ctrl.signal,
				headers: { "user-agent": "poly-regime-classifier-audit/1.0" },
			});
			if (res.status === 429 || res.status >= 500) {
				await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
				continue;
			}
			if (!res.ok) return null;
			return (await res.json()) as T;
		} catch {
			if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
		} finally {
			clearTimeout(timer);
		}
	}
	return null;
}

function parseJsonArr(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const p = JSON.parse(raw);
			return Array.isArray(p) ? p.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

interface GammaMarket {
	conditionId?: string;
	slug?: string;
	outcomes?: string | string[];
	outcomePrices?: string | string[];
	volumeNum?: number;
	volume?: number | string;
	negRisk?: boolean;
	gameStartTime?: string;
	endDate?: string;
	closedTime?: string;
	clobTokenIds?: string | string[];
}
interface GammaEvent {
	slug?: string;
	title?: string;
	negRisk?: boolean;
	startTime?: string;
	endDate?: string;
	closedTime?: string;
	markets?: GammaMarket[];
}
interface DiscoveredCandidate {
	eventSlug: string;
	conditionId: string;
	vertical: VerticalKey;
	source: "r2_preview" | "gamma_supplement";
	bootId: string | null;
	negRisk: boolean;
	eventTimeMs: number;
	endDateMs: number | null;
	outcomes: string[];
	winnerYes: 0 | 1;
}

/**
 * Maps Gamma binary `outcomePrices` to outcome[0] ("YES") settlement payoff:
 * returns `1` when outcomes[0] won (`["1", "0"]`), `0` when outcomes[1] won (`["0", "1"]`).
 */
export function winnerYesFromOutcomePrices(raw: unknown): 0 | 1 | null {
	const ps = parseJsonArr(raw).map(Number);
	if (ps.length !== 2) return null;
	if ((ps[0] as number) >= 0.99 && (ps[1] as number) <= 0.01) return 1;
	if ((ps[1] as number) >= 0.99 && (ps[0] as number) <= 0.01) return 0;
	return null;
}

function pickMarketFromEvent(
	ev: GammaEvent,
	source: "r2_preview" | "gamma_supplement",
	bootId: string | null,
	forced?: VerticalKey,
): DiscoveredCandidate | null {
	const slug = canonicalEventSlug(String(ev.slug ?? ""));
	if (!slug || isEthicsBlocked(`${slug} ${ev.title ?? ""}`)) return null;
	if (bootId) assertNonLockboxBoot(bootId);
	const mkts = (ev.markets ?? []).filter(
		(m) =>
			m.conditionId &&
			winnerYesFromOutcomePrices(m.outcomePrices) !== null &&
			parseJsonArr(m.outcomes).length === 2,
	);
	if (mkts.length === 0) return null;
	mkts.sort(
		(a, b) =>
			Number(b.volumeNum ?? b.volume ?? 0) -
			Number(a.volumeNum ?? a.volume ?? 0),
	);
	const m = mkts[0] as GammaMarket,
		winnerYes = winnerYesFromOutcomePrices(m.outcomePrices) as 0 | 1;
	const endDateMs =
		Date.parse(
			m.endDate ?? ev.endDate ?? m.closedTime ?? ev.closedTime ?? "",
		) || null;
	return {
		eventSlug: slug,
		conditionId: String(m.conditionId).toLowerCase(),
		vertical: forced ?? classifyVertical(slug, Boolean(ev.negRisk)),
		source,
		bootId,
		negRisk: Boolean(ev.negRisk || m.negRisk),
		eventTimeMs:
			Date.parse(m.gameStartTime ?? ev.startTime ?? "") || endDateMs || 0,
		endDateMs,
		outcomes: parseJsonArr(m.outcomes),
		winnerYes,
	};
}

async function runPool<T, R>(
	items: readonly T[],
	conc: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(conc, items.length) }, async () => {
			while (true) {
				const i = next++;
				if (i >= items.length) break;
				out[i] = await fn(items[i] as T);
			}
		}),
	);
	return out;
}

async function fetchConditionTrades(
	cid: string,
	maxPages = 3,
): Promise<{ rows: RawTradeV2[]; truncated: boolean }> {
	const rows: RawTradeV2[] = [];
	let truncated = false,
		cursor: string | null = null;
	for (let p = 0; p < maxPages; p += 1) {
		const qs = new URLSearchParams({
			condition: cid,
			taker_only: "false",
			limit: "500",
		});
		if (cursor) qs.set("cursor", cursor);
		const d = await fetchJson<{
			data?: RawTradeV2[];
			pagination?: { next_cursor?: string | null };
		}>(`${DATA_BASE}/v2/trades?${qs.toString()}`, 10_000);
		if (!d?.data?.length) break;
		rows.push(...d.data);
		cursor = d.pagination?.next_cursor ?? null;
		if (!cursor) break;
		if (p === maxPages - 1) truncated = true;
	}
	return { rows, truncated };
}

async function runR2OosMode(maxEvents: number): Promise<unknown> {
	const cands: DiscoveredCandidate[] = [],
		seen = new Set<string>();
	const add = (c: DiscoveredCandidate | null) => {
		if (c && !seen.has(c.eventSlug)) {
			seen.add(c.eventSlug);
			cands.push(c);
		}
	};
	const anchorRes = await runPool(
		NON_LOCKBOX_R2_ANCHOR_EVENTS,
		6,
		async (ref) => {
			assertNonLockboxBoot(ref.bootId);
			const arr = await fetchJson<GammaEvent[]>(
				`${GAMMA_BASE}/events?slug=${encodeURIComponent(ref.slug)}`,
			);
			return arr?.[0]
				? pickMarketFromEvent(arr[0], "r2_preview", ref.bootId, ref.vertical)
				: null;
		},
	);
	for (const c of anchorRes) add(c);
	for (const sid of [45, 42, 10200, 11297, 11372, 11373]) {
		const arr = await fetchJson<GammaEvent[]>(
			`${GAMMA_BASE}/events?series_id=${sid}&closed=true&limit=12&order=endDate&ascending=false`,
		);
		for (const ev of arr ?? []) {
			if (cands.filter((c) => c.vertical === "crypto").length >= 34) break;
			add(pickMarketFromEvent(ev, "gamma_supplement", null, "crypto"));
		}
	}
	const wArr = await fetchJson<GammaEvent[]>(
		`${GAMMA_BASE}/events?tag_slug=weather&closed=true&limit=40&order=endDate&ascending=false`,
	);
	for (const ev of wArr ?? []) {
		if (cands.filter((c) => c.vertical === "weather").length >= 36) break;
		add(pickMarketFromEvent(ev, "gamma_supplement", null, "weather"));
	}
	for (const off of [0, 100]) {
		const nrArr = await fetchJson<GammaEvent[]>(
			`${GAMMA_BASE}/events?closed=true&limit=100&offset=${off}&order=volume&ascending=false`,
		);
		for (const ev of nrArr ?? []) {
			if (cands.filter((c) => c.vertical === "negrisk").length >= 30) break;
			if (
				!ev.negRisk ||
				classifyVertical(String(ev.slug ?? ""), true) !== "negrisk"
			)
				continue;
			add(pickMarketFromEvent(ev, "gamma_supplement", null, "negrisk"));
		}
	}
	const capped = cands.slice(0, maxEvents);
	let truncatedConds = 0,
		skippedThin = 0,
		fdVerified = 0;
	const feeDist: Record<string, number> = {};
	const prep = await runPool(
		capped,
		6,
		async (c): Promise<PreparedMarket | null> => {
			const [cm, tr] = await Promise.all([
				fetchJson<{ fd?: FeeDescriptor | null; mts?: number }>(
					`${CLOB_BASE}/clob-markets/${c.conditionId}`,
					8_000,
				),
				fetchConditionTrades(c.conditionId, 5),
			]);
			if (tr.truncated) truncatedConds += 1;
			const fd = cm?.fd ?? null,
				mts = typeof cm?.mts === "number" && cm.mts > 0 ? cm.mts : 0.01;
			if (cm) fdVerified += 1;
			const fk = fd ? `${fd.r}/${fd.e}` : cm ? "null" : "missing";
			feeDist[fk] = (feeDist[fk] ?? 0) + 1;
			const prints = dedupeAndOrientPrints(tr.rows, c.outcomes);
			if (prints.length < 30) {
				skippedThin += 1;
				return null;
			}
			const bars = buildCausalBars(prints, 30_000);
			if (bars.length < 18) {
				skippedThin += 1;
				return null;
			}
			const hasInteriorSubCent = prints.some(
				(p) =>
					p.pYes >= 0.04 &&
					p.pYes <= 0.96 &&
					Math.abs(p.pYes * 100 - Math.round(p.pYes * 100)) > 0.05,
			);
			return {
				conditionId: c.conditionId,
				eventSlug: c.eventSlug,
				vertical: c.vertical,
				source: c.source,
				bootId: c.bootId,
				negRisk: c.negRisk,
				eventTimeMs: c.eventTimeMs,
				endDateMs: c.endDateMs,
				winnerYes: c.winnerYes,
				fd,
				mts,
				hasInteriorSubCent,
				truncated: tr.truncated,
				prints,
				bars,
				features: extractCausalPitFeatures(bars, c.endDateMs, prints),
			};
		},
	);
	return evaluateCohort(
		prep.filter((m): m is PreparedMarket => m !== null),
		"r2-oos",
		{
			candidatesDiscovered: capped.length,
			skippedThin,
			truncatedConds,
			fdVerified,
			feeDist,
		},
	);
}

async function runLiveWsL2Mode(durationS: number): Promise<unknown> {
	const arr = await fetchJson<GammaEvent[]>(
		`${GAMMA_BASE}/events?active=true&closed=false&limit=40&order=volume24hr&ascending=false`,
	);
	const targets: Array<{
		tokenId: string;
		vertical: VerticalKey;
		slug: string;
	}> = [];
	const seenV: Record<VerticalKey, number> = {
		sports: 0,
		crypto: 0,
		weather: 0,
		negrisk: 0,
	};
	for (const ev of arr ?? []) {
		const slug = canonicalEventSlug(String(ev.slug ?? ""));
		if (!slug || isEthicsBlocked(`${slug} ${ev.title ?? ""}`)) continue;
		const v = classifyVertical(slug, Boolean(ev.negRisk));
		if (seenV[v] >= 3) continue;
		const toks = parseJsonArr(ev.markets?.[0]?.clobTokenIds);
		if (!toks[0]) continue;
		targets.push({ tokenId: toks[0], vertical: v, slug });
		seenV[v] += 1;
		if (targets.length >= 12) break;
	}
	const WsCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
	if (!WsCtor || targets.length === 0)
		return {
			mode: "live-ws-l2",
			status: "unavailable",
			targets: targets.length,
		};
	const engines = new Map(
		targets.map((t) => [t.tokenId, createStreamingFeatureEngine()]),
	);
	const regCounts: Record<PricingRegime, number> = {
		stationary_chop: 0,
		post_shock_overshoot: 0,
		momentum_continuation: 0,
		lead_flip_inflection: 0,
		one_way_blowout: 0,
	};
	let frames = 0,
		obiL5NonNull = 0,
		maxHawkes = 0,
		maxCusum = 0,
		warming = 0,
		warmed = 0,
		errors = 0;
	await new Promise<void>((done) => {
		const ws = new WsCtor(WS_URL);
		const timer = setTimeout(() => {
			try {
				ws.close();
			} catch {}
			done();
		}, durationS * 1000);
		ws.onopen = () =>
			ws.send(
				JSON.stringify({
					type: "market",
					assets_ids: targets.map((t) => t.tokenId),
				}),
			);
		ws.onerror = () => {
			errors += 1;
		};
		ws.onclose = () => {
			clearTimeout(timer);
			done();
		};
		ws.onmessage = (evt) => {
			const nowMs = Date.now();
			let parsed: unknown;
			try {
				parsed = JSON.parse(String(evt.data));
			} catch {
				return;
			}
			for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
				if (!raw || typeof raw !== "object") continue;
				const rec = raw as Record<string, unknown>,
					eng = engines.get(String(rec.asset_id ?? ""));
				if (!eng) continue;
				frames += 1;
				if (Array.isArray(rec.bids) && Array.isArray(rec.asks)) {
					const lvls = (xs: unknown[]) =>
						xs
							.map((l) => ({
								price: Number((l as { price?: string }).price),
								size: Number((l as { size?: string }).size),
							}))
							.filter(
								(l) =>
									Number.isFinite(l.price) &&
									l.price > 0 &&
									l.price < 1 &&
									Number.isFinite(l.size) &&
									l.size > 0,
							);
					const bids = lvls(rec.bids)
						.sort((a, b) => b.price - a.price)
						.slice(0, 5);
					const asks = lvls(rec.asks)
						.sort((a, b) => a.price - b.price)
						.slice(0, 5);
					if (bids[0] && asks[0] && bids[0].price < asks[0].price) {
						const snap = eng.observeBook(
							{
								observedAtMs: nowMs,
								bestBid: bids[0].price,
								bestBidShares: bids[0].size,
								bestAsk: asks[0].price,
								bestAskShares: asks[0].size,
								topBids: bids,
								topAsks: asks,
							},
							nowMs,
						);
						if (snap.obiL5 !== null) obiL5NonNull += 1;
						if ((snap.hawkesLambda ?? 0) > maxHawkes)
							maxHawkes = snap.hawkesLambda ?? 0;
						const cm = Math.max(snap.cusumUp, snap.cusumDown);
						if (cm > maxCusum) maxCusum = cm;
						const sig = classifyPricingRegimeFromSnapshot(snap);
						if (!sig.warmedUp) warming += 1;
						else {
							warmed += 1;
							regCounts[sig.regime] += 1;
						}
					}
				} else if (rec.event_type === "last_trade_price") {
					const px = Number(rec.price),
						sz = Number(rec.size ?? 1),
						side =
							String(rec.side ?? "BUY").toUpperCase() === "SELL"
								? "SELL"
								: "BUY";
					if (
						Number.isFinite(px) &&
						px > 0 &&
						px < 1 &&
						Number.isFinite(sz) &&
						sz > 0
					)
						eng.observeTrade({
							observedAtMs: nowMs,
							price: px,
							size: sz,
							side,
						});
				}
			}
		};
	});
	return {
		mode: "live-ws-l2",
		durationS,
		assets: targets.length,
		byVertical: seenV,
		frames,
		obiL5NonNull,
		warming,
		warmed,
		maxHawkes: r4(maxHawkes),
		maxCusum: r4(maxCusum),
		errors,
		regimeCounts: regCounts,
	};
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	let mode = "fixture",
		maxEvents = 180,
		durationS = 75,
		inputPath = "";
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--mode") mode = argv[++i] ?? "fixture";
		else if (a === "--max-events")
			maxEvents = Math.max(20, Math.min(220, Number(argv[++i] ?? 180)));
		else if (a === "--duration-s")
			durationS = Math.max(10, Math.min(120, Number(argv[++i] ?? 75)));
		else if (a === "--input") inputPath = argv[++i] ?? "";
	}
	let result: unknown;
	if (mode === "fixture")
		result = evaluateCohort(buildFixtureMarkets(120), "fixture", {});
	else if (mode === "r2-oos") result = await runR2OosMode(maxEvents);
	else if (mode === "live-ws-l2") result = await runLiveWsL2Mode(durationS);
	else if (mode === "r2-catalog-audit") {
		if (!inputPath) throw new Error("--input <dir-or-file> required");
		const abs = resolve(inputPath);
		const files = abs.endsWith(".json")
			? [abs]
			: readdirSync(abs)
					.filter((f) => f.endsWith(".json"))
					.sort()
					.map((f) => join(abs, f));
		result = analyzeCatalogBacktestComparison(
			files.map((f) => JSON.parse(readFileSync(f, "utf8")) as CatalogRunLike),
		);
	} else throw new Error(`unknown --mode: ${mode}`);
	const json = JSON.stringify(result);
	if (process.env.POLY_RESEARCH_RESULT_FILE)
		writeFileSync(process.env.POLY_RESEARCH_RESULT_FILE, json, "utf8");
	if (
		mode !== "r2-catalog-audit" &&
		Buffer.byteLength(json, "utf8") > MAX_RESULT_BYTES
	)
		console.error(
			`warning: ${Buffer.byteLength(json, "utf8")}B > ${MAX_RESULT_BYTES}B`,
		);
	console.log(json);
}

const isMain = (() => {
	try {
		return (
			Boolean(process.argv[1]) &&
			pathToFileURL(realpathSync(process.argv[1] as string)).href ===
				import.meta.url
		);
	} catch {
		return false;
	}
})();
if (isMain)
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	});
