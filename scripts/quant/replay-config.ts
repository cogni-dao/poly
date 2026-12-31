// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Shared replay configuration resolver (task.1791071299, task.1791071398).
 *
 * Resolves canonical semver-separated `poly-maker-*` profiles from
 * `app/src/features/algorithms/market-maker/presets.ts`, frozen `v1` presets
 * (including `"V2"` = `velocityPauseCents: 2`), and `poly.rewards-maker`
 * `"DEFAULT"`, keeping deprecated `RN1_V2*` strings strictly as read-only
 * replay aliases (`ABSENT_IS_OLD`, zero planner digest change).
 *
 * Also parses replay-only `rewardsSelector*` overrides and strips them before
 * schema validation and `hashCanonical` (`RIGHT_IDENTITY`).
 */

import { hashCanonical } from "../../app/src/features/algorithms/contract";
import { MarketMakerConfigSchema } from "../../app/src/features/algorithms/market-maker/definition";
import type { MarketMakerConfig } from "../../app/src/features/algorithms/market-maker/planner/plan";
import {
	getMarketMakerPreset,
	POLY_MAKER_AT_BB_CONFIG,
	POLY_MAKER_CORE_CONFIG,
	POLY_MAKER_INTELLIGENT_CONFIG,
	POLY_MAKER_REWARDS_CONFIG,
	type PolyMakerProfileConfig,
	type PolyMakerProfileId,
	resolvePolyMakerProfile,
} from "../../app/src/features/algorithms/market-maker/presets";
import { MetarLockConfigSchema } from "../../app/src/features/algorithms/metar-lock/definition";
import {
	DEFAULT_METAR_LOCK_CONFIG,
	type MetarLockConfig,
} from "../../app/src/features/algorithms/metar-lock/planner/plan";
import {
	DEFAULT_METAR_DAILY_LOW_CONFIG,
	type MetarDailyLowConfig,
} from "../../app/src/features/algorithms/metar-lock/post-trough";
import { MetarDailyLowConfigSchema } from "../../app/src/features/algorithms/metar-lock/post-trough-schema";
import { RewardsMakerConfigSchema } from "../../app/src/features/algorithms/rewards-maker/definition";
import {
	DEFAULT_REWARDS_MAKER_CONFIG,
	type RewardsMakerConfig,
} from "../../app/src/features/algorithms/rewards-maker/planner/plan";
import {
	MAX_SCORING_SLOT_CAP_USD,
	METAR_WEATHER_RANKER_ABSENT_VERSION,
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	METAR_WEATHER_RANKER_VERSIONS,
	type MetarWeatherRankerVersion,
	MIN_SCORING_SLOT_CAP_USD,
	REWARDS_RANKER_VERSIONS,
	type RewardsRankerVersion,
	resolveMetarWeatherRankerVersion,
	resolveRewardsRankerVersion,
} from "../../app/src/features/algorithms/selectors";
import { parseConfigSpec } from "./planner-replay-lib";

export {
	POLY_MAKER_AT_BB_CONFIG,
	POLY_MAKER_CORE_CONFIG,
	POLY_MAKER_INTELLIGENT_CONFIG,
	POLY_MAKER_REWARDS_CONFIG,
	parseConfigSpec,
};

/** @deprecated Read-only alias for `POLY_MAKER_CORE_CONFIG`. Use `poly-maker-core`. */
export const RN1_V2_REFERENCE_CONFIG: PolyMakerProfileConfig =
	POLY_MAKER_CORE_CONFIG;

/** @deprecated Read-only alias for `POLY_MAKER_AT_BB_CONFIG`. Use `poly-maker-at-bb`. */
export const RN1_V2_AT_BB_REFERENCE_CONFIG: PolyMakerProfileConfig =
	POLY_MAKER_AT_BB_CONFIG;

/** @deprecated Read-only alias for `POLY_MAKER_REWARDS_CONFIG`. Use `poly-maker-rewards`. */
export const RN1_V2_REWARDS_REFERENCE_CONFIG: PolyMakerProfileConfig =
	POLY_MAKER_REWARDS_CONFIG;

const FORBIDDEN_OVERRIDE_SEGMENTS = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

const NESTED_OVERRIDE_ALLOWLIST: Readonly<Record<string, ReadonlySet<string>>> =
	{
		rewardsBand: new Set([
			"quoteOffsetFraction",
			"maxQuoteOffsetCents",
			"staleBookMs",
			"requoteTicks",
			"minHoursToExpiry",
			"skewEnabled",
			"dropCancelEager",
			"maxEventSumProb",
		]),
		weatherFloor: new Set(["enabled", "failClosed"]),
	};

const REWARDS_SELECTOR_KEYS = new Set([
	"rewardsSelector",
	"rewardsSelectorSlotCapUsd",
	"rewardsSelectorMaxMarkets",
]);

const MAX_SELECTOR_MAX_MARKETS = 200;

const SELECTOR_SHORTHAND_RE = /^v([1-9][0-9]*(?:\.[0-9]+)?)$/;
const SELECTOR_DASH_RE = /^rewards-ranker-v([1-9][0-9]*(?:\.[0-9]+)?)$/;
const SELECTOR_SLASH_RE = /^rewards-ranker\/v([1-9][0-9]*(?:\.[0-9]+)?)$/;

export interface RewardsSelectorReplayConfig {
	readonly versionId: string;
	readonly scoringSlotCapUsd?: number;
	readonly maxMarkets?: number | null;
}

/**
 * Normalize `v<N>`, `rewards-ranker-v<N>`, or `rewards-ranker/v<N>` and resolve
 * dynamically via `resolveRewardsRankerVersion` (zero hardcoded version list).
 */
export function normalizeAndResolveRewardsSelectorVersion(
	raw: string,
	resolveVersion: (
		version: string | undefined,
	) => RewardsRankerVersion | null = resolveRewardsRankerVersion,
): string {
	if (typeof raw !== "string") {
		throw new Error("rewardsSelector must be a version string");
	}
	const trimmed = raw.trim();
	if (trimmed === "" || FORBIDDEN_OVERRIDE_SEGMENTS.has(trimmed)) {
		throw new Error(`rewardsSelector "${raw}" is forbidden or empty`);
	}
	let canonicalId: string | null = null;
	const shortMatch = SELECTOR_SHORTHAND_RE.exec(trimmed);
	if (shortMatch) {
		canonicalId = `rewards-ranker/v${shortMatch[1]}`;
	} else {
		const dashMatch = SELECTOR_DASH_RE.exec(trimmed);
		if (dashMatch) {
			canonicalId = `rewards-ranker/v${dashMatch[1]}`;
		} else {
			const slashMatch = SELECTOR_SLASH_RE.exec(trimmed);
			if (slashMatch) {
				canonicalId = `rewards-ranker/v${slashMatch[1]}`;
			}
		}
	}
	if (!canonicalId) {
		const available = Object.keys(REWARDS_RANKER_VERSIONS).sort().join(", ");
		throw new Error(
			`unknown rewards-ranker selector version "${raw}" (available: ${available})`,
		);
	}
	const resolved = resolveVersion(canonicalId);
	if (!resolved) {
		const available = Object.keys(REWARDS_RANKER_VERSIONS).sort().join(", ");
		throw new Error(
			`unknown rewards-ranker selector version "${raw}" (available: ${available})`,
		);
	}
	return resolved.id;
}

function extractRewardsSelectorOverrides(
	overrides: Record<string, number | boolean | string>,
): {
	readonly configOverrides: Record<string, number | boolean | string>;
	readonly rewardsSelector?: RewardsSelectorReplayConfig;
	readonly cryptoFairMode?: CryptoFairReplayMode;
} {
	const configOverrides: Record<string, number | boolean | string> = {};
	let rawVersion: number | boolean | string | undefined;
	let hasVersion = false;
	let rawSlotCap: number | boolean | string | undefined;
	let hasSlotCap = false;
	let rawMaxMarkets: number | boolean | string | undefined;
	let hasMaxMarkets = false;

	for (const [key, value] of Object.entries(overrides)) {
		if (!REWARDS_SELECTOR_KEYS.has(key)) {
			configOverrides[key] = value;
			continue;
		}
		if (key === "rewardsSelector") {
			rawVersion = value;
			hasVersion = true;
		} else if (key === "rewardsSelectorSlotCapUsd") {
			rawSlotCap = value;
			hasSlotCap = true;
		} else if (key === "rewardsSelectorMaxMarkets") {
			rawMaxMarkets = value;
			hasMaxMarkets = true;
		}
	}

	if (!hasVersion) {
		if (hasSlotCap || hasMaxMarkets) {
			throw new Error(
				"rewardsSelectorSlotCapUsd and rewardsSelectorMaxMarkets require rewardsSelector",
			);
		}
		return { configOverrides };
	}

	if (typeof rawVersion !== "string") {
		throw new Error(
			`rewardsSelector must be a version string (got ${typeof rawVersion}: ${String(rawVersion)})`,
		);
	}
	if (rawVersion === "unset") {
		throw new Error('cannot unset "rewardsSelector"');
	}
	const versionId = normalizeAndResolveRewardsSelectorVersion(rawVersion);

	let scoringSlotCapUsd: number | undefined;
	if (hasSlotCap) {
		if (
			typeof rawSlotCap !== "number" ||
			!Number.isFinite(rawSlotCap) ||
			rawSlotCap < MIN_SCORING_SLOT_CAP_USD ||
			rawSlotCap > MAX_SCORING_SLOT_CAP_USD
		) {
			throw new Error(
				`rewardsSelectorSlotCapUsd must be a finite number in [${MIN_SCORING_SLOT_CAP_USD}, ${MAX_SCORING_SLOT_CAP_USD}]`,
			);
		}
		scoringSlotCapUsd = rawSlotCap;
	}

	let maxMarkets: number | undefined;
	if (hasMaxMarkets) {
		if (
			typeof rawMaxMarkets !== "number" ||
			!Number.isFinite(rawMaxMarkets) ||
			!Number.isInteger(rawMaxMarkets) ||
			rawMaxMarkets < 1 ||
			rawMaxMarkets > MAX_SELECTOR_MAX_MARKETS
		) {
			throw new Error(
				`rewardsSelectorMaxMarkets must be an integer in [1, ${MAX_SELECTOR_MAX_MARKETS}]`,
			);
		}
		maxMarkets = rawMaxMarkets;
	}

	return {
		configOverrides,
		rewardsSelector: {
			versionId,
			...(scoringSlotCapUsd !== undefined ? { scoringSlotCapUsd } : {}),
			...(maxMarkets !== undefined ? { maxMarkets } : {}),
		},
	};
}

export type CryptoFairReplayMode = "bs_iv" | "rv_svi_total_var_ensemble";

/**
 * Normalize replay-only `cryptoFairMode` (`"off"`/`"none"` -> `null`,
 * `"bs_iv"`, or `"rv_svi_total_var_ensemble"`).
 */
export function normalizeCryptoFairMode(
	raw: string,
): CryptoFairReplayMode | null {
	if (typeof raw !== "string") {
		throw new Error("cryptoFairMode must be a string");
	}
	const trimmed = raw.trim();
	if (trimmed === "" || FORBIDDEN_OVERRIDE_SEGMENTS.has(trimmed)) {
		throw new Error(`cryptoFairMode "${raw}" is forbidden or empty`);
	}
	if (trimmed === "off" || trimmed === "none") return null;
	if (trimmed === "bs_iv" || trimmed === "rv_svi_total_var_ensemble") {
		return trimmed;
	}
	throw new Error(
		`unknown cryptoFairMode "${raw}" (expected bs_iv, rv_svi_total_var_ensemble, off, or none)`,
	);
}

function extractCryptoFairModeOverride(
	overrides: Record<string, number | boolean | string>,
): {
	readonly configOverrides: Record<string, number | boolean | string>;
	readonly cryptoFairMode?: CryptoFairReplayMode;
} {
	if (!Object.hasOwn(overrides, "cryptoFairMode")) {
		return { configOverrides: overrides };
	}
	const configOverrides: Record<string, number | boolean | string> = {};
	let rawMode: number | boolean | string | undefined;
	for (const [key, value] of Object.entries(overrides)) {
		if (key === "cryptoFairMode") {
			rawMode = value;
			continue;
		}
		configOverrides[key] = value;
	}
	if (typeof rawMode !== "string") {
		throw new Error(
			`cryptoFairMode must be a string (got ${typeof rawMode}: ${String(rawMode)})`,
		);
	}
	if (rawMode.trim() === "unset") {
		throw new Error('cannot unset "cryptoFairMode"');
	}
	const normalized = normalizeCryptoFairMode(rawMode);
	return {
		configOverrides,
		...(normalized !== null ? { cryptoFairMode: normalized } : {}),
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface ResolvedReplayConfig {
	readonly config: MarketMakerConfig;
	readonly hash: string;
	readonly overrides: Record<string, number | boolean | string>;
	readonly profileName?: PolyMakerProfileId;
	readonly semver?: string;
	readonly deprecatedAlias?: string;
	readonly rewardsSelector?: RewardsSelectorReplayConfig;
	readonly cryptoFairMode?: CryptoFairReplayMode;
}

/**
 * Resolve canonical `"poly-maker-core"`, `"poly-maker-at-bb"`,
 * `"poly-maker-rewards"`, `"poly-maker-intelligent"`, deprecated read-only
 * aliases (`RN1_V2*`), or any frozen `presets.ts` id/name + allowlisted
 * overrides (supports `key=unset`, `rewardsBand=default`,
 * `weatherFloor=true|false`, dotted `rewardsBand.*` / `weatherFloor.*`, `v3`
 * knobs, and replay-only `rewardsSelector*` overrides).
 */
export function resolveReplayConfig(spec: string): ResolvedReplayConfig {
	const { presetId, overrides: rawOverrides } = parseConfigSpec(spec);
	const { configOverrides: afterRewards, rewardsSelector } =
		extractRewardsSelectorOverrides(rawOverrides);
	const { configOverrides, cryptoFairMode } =
		extractCryptoFairModeOverride(afterRewards);
	const profileMatch = resolvePolyMakerProfile(presetId);
	const legacyPreset = profileMatch
		? undefined
		: getMarketMakerPreset(presetId);
	const base = profileMatch?.profile.config ?? legacyPreset?.config;
	if (!base) {
		throw new Error(
			`no preset "${presetId}" in market-maker/presets.ts (profiles: poly-maker-core, poly-maker-at-bb, poly-maker-rewards, poly-maker-intelligent)`,
		);
	}
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(configOverrides)) {
		const segments = key.split(".");
		for (const seg of segments) {
			if (seg === "" || FORBIDDEN_OVERRIDE_SEGMENTS.has(seg)) {
				throw new Error(`override key "${key}" is forbidden`);
			}
		}
		if (segments.length > 2) {
			throw new Error(`override key "${key}" exceeds max nesting depth 2`);
		}
		if (segments.length === 2) {
			const [parent, child] = segments as [string, string];
			const allowed = NESTED_OVERRIDE_ALLOWLIST[parent];
			if (!allowed?.has(child)) {
				throw new Error(`override key "${key}" is not allowlisted`);
			}
			if (value === "unset") {
				const existing = merged[parent];
				if (!isPlainRecord(existing) || !Object.hasOwn(existing, child)) {
					throw new Error(
						`cannot unset "${key}": not set on preset "${presetId}"`,
					);
				}
				const clone: Record<string, unknown> = { ...existing };
				delete clone[child];
				merged[parent] = clone;
			} else {
				const existing = merged[parent];
				const clone: Record<string, unknown> = isPlainRecord(existing)
					? { ...existing }
					: {};
				clone[child] = value;
				merged[parent] = clone;
			}
			continue;
		}
		if (key === "rewardsBand") {
			if (value === "unset") {
				if (!Object.hasOwn(base, key)) {
					throw new Error(
						`cannot unset "${key}": not set on preset "${presetId}"`,
					);
				}
				delete merged[key];
			} else if (value === "default") {
				merged[key] = {};
			} else {
				throw new Error(
					`invalid shorthand rewardsBand=${String(value)} (use "default", "unset", or rewardsBand.<field>=<value>)`,
				);
			}
			continue;
		}
		if (key === "weatherFloor") {
			if (value === "unset") {
				if (!Object.hasOwn(base, key)) {
					throw new Error(
						`cannot unset "${key}": not set on preset "${presetId}"`,
					);
				}
				delete merged[key];
			} else if (typeof value === "boolean") {
				merged[key] = { enabled: value };
			} else {
				throw new Error(
					`invalid shorthand weatherFloor=${String(value)} (use true, false, "unset", or weatherFloor.<field>=<value>)`,
				);
			}
			continue;
		}
		if (value === "unset") {
			if (!Object.hasOwn(base, key)) {
				throw new Error(
					`cannot unset "${key}": not set on preset "${presetId}"`,
				);
			}
			delete merged[key];
		} else {
			merged[key] = value;
		}
	}
	const parsed = MarketMakerConfigSchema.parse(merged);
	if (rewardsSelector && parsed.rewardsBand === undefined) {
		throw new Error(
			"rewardsSelector requires a rewardsBand profile (e.g. poly-maker-rewards or rewardsBand=default)",
		);
	}
	if (cryptoFairMode !== undefined && parsed.engineVersion !== "v3") {
		throw new Error(
			'cryptoFairMode requires an engineVersion="v3" profile (e.g. poly-maker-intelligent)',
		);
	}
	return {
		config: parsed as MarketMakerConfig,
		hash: hashCanonical(parsed),
		overrides: configOverrides,
		...(profileMatch ? { profileName: profileMatch.profile.name } : {}),
		...(profileMatch
			? { semver: profileMatch.profile.semver }
			: legacyPreset
				? { semver: legacyPreset.semver }
				: {}),
		...(profileMatch?.viaDeprecatedAlias ? { deprecatedAlias: presetId } : {}),
		...(rewardsSelector ? { rewardsSelector } : {}),
		...(cryptoFairMode !== undefined ? { cryptoFairMode } : {}),
	};
}

export interface ResolvedRewardsMakerReplayConfig {
	readonly config: RewardsMakerConfig;
	readonly hash: string;
	readonly overrides: Record<string, number | boolean | string>;
	readonly rewardsSelector?: RewardsSelectorReplayConfig;
	readonly cryptoFairMode?: CryptoFairReplayMode;
}

/** Resolve `"DEFAULT[,k=v...]"` (including replay-only `rewardsSelector*`) for `poly.rewards-maker` hosted catalog replays. */
export function resolveRewardsMakerReplayConfig(
	spec: string,
): ResolvedRewardsMakerReplayConfig {
	const { presetId, overrides: rawOverrides } = parseConfigSpec(spec);
	if (presetId !== "DEFAULT") {
		throw new Error(
			`unknown rewards-maker preset "${presetId}"; expected "DEFAULT"`,
		);
	}
	const { configOverrides, rewardsSelector } =
		extractRewardsSelectorOverrides(rawOverrides);
	const merged: Record<string, unknown> = { ...DEFAULT_REWARDS_MAKER_CONFIG };
	for (const [key, value] of Object.entries(configOverrides)) {
		if (value === "unset") {
			if (!Object.hasOwn(DEFAULT_REWARDS_MAKER_CONFIG, key)) {
				throw new Error(`cannot unset "${key}": not set on preset "DEFAULT"`);
			}
			delete merged[key];
		} else {
			merged[key] = value;
		}
	}
	const parsed = RewardsMakerConfigSchema.parse(merged);
	return {
		config: parsed as RewardsMakerConfig,
		hash: hashCanonical(parsed),
		overrides: configOverrides,
		...(rewardsSelector ? { rewardsSelector } : {}),
	};
}

const METAR_SELECTOR_KEYS = new Set([
	"metarSelector",
	"metarSelectorMaxMarkets",
]);
const METAR_SELECTOR_DASH_RE =
	/^metar-weather-ranker-(v[1-9][0-9]*(?:\.[0-9]+)?|[a-z][a-z0-9-]*)$/;
const METAR_SELECTOR_SLASH_RE =
	/^metar-weather-ranker\/(v[1-9][0-9]*(?:\.[0-9]+)?|[a-z][a-z0-9-]*)$/;

export interface MetarSelectorReplayConfig {
	readonly versionId: string;
	readonly maxMarkets?: number | null;
}

export interface ResolvedMetarLockReplayConfig {
	readonly config: MetarLockConfig;
	readonly hash: string;
	readonly overrides: Record<string, number | boolean | string>;
	readonly metarSelector: MetarSelectorReplayConfig | null;
}

export interface ResolvedMetarDailyLowReplayConfig {
	readonly config: MetarDailyLowConfig;
	readonly hash: string;
	readonly overrides: Record<string, number | boolean | string>;
	readonly metarSelector: MetarSelectorReplayConfig | null;
}

/**
 * Normalize `v<N>`, `daily-low`, `metar-weather-ranker-<id>`, or
 * `metar-weather-ranker/<id>` and resolve dynamically via
 * `resolveMetarWeatherRankerVersion`.
 */
export function normalizeAndResolveMetarSelectorVersion(
	raw: string,
	resolveVersion: (
		version: string | undefined,
	) => MetarWeatherRankerVersion | null = resolveMetarWeatherRankerVersion,
): string {
	if (typeof raw !== "string") {
		throw new Error("metarSelector must be a version string");
	}
	const trimmed = raw.trim();
	if (trimmed === "" || FORBIDDEN_OVERRIDE_SEGMENTS.has(trimmed)) {
		throw new Error(`metarSelector "${raw}" is forbidden or empty`);
	}
	let canonicalId: string | null = null;
	if (trimmed === "daily-low") {
		canonicalId = METAR_WEATHER_RANKER_DAILY_LOW_VERSION;
	} else {
		const shortMatch = SELECTOR_SHORTHAND_RE.exec(trimmed);
		if (shortMatch) {
			canonicalId = `metar-weather-ranker/v${shortMatch[1]}`;
		} else {
			const dashMatch = METAR_SELECTOR_DASH_RE.exec(trimmed);
			if (dashMatch) {
				canonicalId = `metar-weather-ranker/${dashMatch[1]}`;
			} else {
				const slashMatch = METAR_SELECTOR_SLASH_RE.exec(trimmed);
				if (slashMatch) {
					canonicalId = `metar-weather-ranker/${slashMatch[1]}`;
				}
			}
		}
	}
	if (!canonicalId) {
		const available = Object.keys(METAR_WEATHER_RANKER_VERSIONS)
			.sort()
			.join(", ");
		throw new Error(
			`unknown metar-weather-ranker selector version "${raw}" (available: ${available})`,
		);
	}
	const resolved = resolveVersion(canonicalId);
	if (!resolved) {
		const available = Object.keys(METAR_WEATHER_RANKER_VERSIONS)
			.sort()
			.join(", ");
		throw new Error(
			`unknown metar-weather-ranker selector version "${raw}" (available: ${available})`,
		);
	}
	return resolved.id;
}

function extractMetarSelectorOverrides(
	overrides: Record<string, number | boolean | string>,
	defaultMetarSelector?: string | null,
): {
	readonly configOverrides: Record<string, number | boolean | string>;
	readonly metarSelector: MetarSelectorReplayConfig | null;
} {
	const configOverrides: Record<string, number | boolean | string> = {};
	let rawVersion: number | boolean | string | undefined;
	let hasVersion = false;
	let rawMaxMarkets: number | boolean | string | undefined;
	let hasMaxMarkets = false;

	for (const [key, value] of Object.entries(overrides)) {
		if (!METAR_SELECTOR_KEYS.has(key)) {
			configOverrides[key] = value;
			continue;
		}
		if (key === "metarSelector") {
			rawVersion = value;
			hasVersion = true;
		} else if (key === "metarSelectorMaxMarkets") {
			rawMaxMarkets = value;
			hasMaxMarkets = true;
		}
	}

	const effRaw: number | boolean | string | null = hasVersion
		? (rawVersion as number | boolean | string)
		: defaultMetarSelector !== undefined
			? defaultMetarSelector
			: METAR_WEATHER_RANKER_ABSENT_VERSION;

	let metarSelector: MetarSelectorReplayConfig | null = null;
	if (effRaw !== null) {
		if (typeof effRaw !== "string") {
			throw new Error(
				`metarSelector must be a version string or "none"/"off" (got ${typeof effRaw}: ${String(effRaw)})`,
			);
		}
		const trimmed = effRaw.trim();
		if (trimmed === "unset") {
			throw new Error('cannot unset "metarSelector"');
		}
		if (trimmed === "none" || trimmed === "off") {
			metarSelector = null;
		} else {
			const versionId = normalizeAndResolveMetarSelectorVersion(trimmed);
			metarSelector = { versionId };
		}
	}

	if (hasMaxMarkets) {
		if (metarSelector === null) {
			throw new Error(
				"metarSelectorMaxMarkets requires an active metarSelector (not none/off)",
			);
		}
		if (
			typeof rawMaxMarkets !== "number" ||
			!Number.isFinite(rawMaxMarkets) ||
			!Number.isInteger(rawMaxMarkets) ||
			rawMaxMarkets < 1 ||
			rawMaxMarkets > MAX_SELECTOR_MAX_MARKETS
		) {
			throw new Error(
				`metarSelectorMaxMarkets must be an integer in [1, ${MAX_SELECTOR_MAX_MARKETS}]`,
			);
		}
		metarSelector = { ...metarSelector, maxMarkets: rawMaxMarkets };
	}

	return { configOverrides, metarSelector };
}

/**
 * Resolve `"DEFAULT[,k=v...]"` (including replay-only `metarSelector*` stripped
 * before schema parse and `hashCanonical`) for `poly.metar-lock` hosted replays.
 * Defaults `metarSelector` to `metar-weather-ranker/v1` so `MMMX` is gated.
 */
export function resolveMetarLockReplayConfig(
	spec: string,
	options?: { readonly defaultMetarSelector?: string | null },
): ResolvedMetarLockReplayConfig {
	const { presetId, overrides: rawOverrides } = parseConfigSpec(spec);
	if (presetId !== "DEFAULT") {
		throw new Error(
			`unknown metar-lock preset "${presetId}"; expected "DEFAULT"`,
		);
	}
	const { configOverrides, metarSelector } = extractMetarSelectorOverrides(
		rawOverrides,
		options?.defaultMetarSelector,
	);
	if (metarSelector?.versionId === METAR_WEATHER_RANKER_DAILY_LOW_VERSION) {
		throw new Error(
			'daily_high preset "DEFAULT" cannot use metar-weather-ranker/daily-low (use "DAILY_LOW")',
		);
	}
	const merged: Record<string, unknown> = { ...DEFAULT_METAR_LOCK_CONFIG };
	for (const [key, value] of Object.entries(configOverrides)) {
		if (FORBIDDEN_OVERRIDE_SEGMENTS.has(key)) {
			throw new Error(`override key "${key}" is forbidden`);
		}
		if (value === "unset") {
			if (!Object.hasOwn(DEFAULT_METAR_LOCK_CONFIG, key)) {
				throw new Error(`cannot unset "${key}": not set on preset "DEFAULT"`);
			}
			delete merged[key];
		} else {
			merged[key] = value;
		}
	}
	const parsed = MetarLockConfigSchema.parse(merged);
	return {
		config: parsed as MetarLockConfig,
		hash: hashCanonical(parsed),
		overrides: configOverrides,
		metarSelector,
	};
}

/**
 * Resolve `"DAILY_LOW[,k=v...]"` for isolated `daily_low` morning post-trough
 * hosted replays (`story.5076`). Defaults `metarSelector` to
 * `metar-weather-ranker/daily-low` (`MMMX` + `ZGSZ` gated), rejects `v1`, and
 * enforces `maker_only` via `MetarDailyLowConfigSchema`.
 */
export function resolveMetarDailyLowReplayConfig(
	spec: string,
	options?: { readonly defaultMetarSelector?: string | null },
): ResolvedMetarDailyLowReplayConfig {
	const { presetId, overrides: rawOverrides } = parseConfigSpec(spec);
	if (presetId !== "DAILY_LOW") {
		throw new Error(
			`unknown metar-daily-low preset "${presetId}"; expected "DAILY_LOW"`,
		);
	}
	const { configOverrides, metarSelector } = extractMetarSelectorOverrides(
		rawOverrides,
		options?.defaultMetarSelector !== undefined
			? options.defaultMetarSelector
			: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	);
	if (
		metarSelector !== null &&
		metarSelector.versionId !== METAR_WEATHER_RANKER_DAILY_LOW_VERSION
	) {
		throw new Error(
			`daily_low preset "DAILY_LOW" requires metarSelector="${METAR_WEATHER_RANKER_DAILY_LOW_VERSION}" (got "${metarSelector.versionId}")`,
		);
	}
	const merged: Record<string, unknown> = { ...DEFAULT_METAR_DAILY_LOW_CONFIG };
	for (const [key, value] of Object.entries(configOverrides)) {
		if (FORBIDDEN_OVERRIDE_SEGMENTS.has(key)) {
			throw new Error(`override key "${key}" is forbidden`);
		}
		if (value === "unset") {
			if (!Object.hasOwn(DEFAULT_METAR_DAILY_LOW_CONFIG, key)) {
				throw new Error(`cannot unset "${key}": not set on preset "DAILY_LOW"`);
			}
			delete merged[key];
		} else {
			merged[key] = value;
		}
	}
	const parsed = MetarDailyLowConfigSchema.parse(merged);
	return {
		config: parsed as MetarDailyLowConfig,
		hash: hashCanonical(parsed),
		overrides: configOverrides,
		metarSelector,
	};
}
