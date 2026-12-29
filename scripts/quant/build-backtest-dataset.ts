#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/build-backtest-dataset`
 * Purpose: Deterministic CLI to build, list, inspect, and emit `--conditions-file`
 *   payloads from immutable `datasets/manifests/<family>/<dataset-id>.json`
 *   manifests (`task.1791071316`).
 * Scope:
 *   - Zero Parquet duplication (manifests reference R2 `<env>/<bootId>` roots).
 *   - Zero PnL / winner / Poly-fill filtering (`pnlFiltering: false` always).
 *   - RN1 reads strictly hit Data API `/v2/activity` (never `/v2/trades`),
 *     throttled <= 60 req/min, persisting `truncated` explicitly.
 *   - `openingMid` accepts a bounded first-frame JSON map (`bestBid < bestAsk`
 *     after `raw_book`, strictly pre-fill and pre-kickoff when recorded pre-game,
 *     else `null` -> `"unknown"`). `catalog_replay_meta.py` skips delta/trade Parquet.
 *   - Never overwrites an existing manifest snapshot; bump version `vN -> vN+1`.
 * Links: https://poly.cognidao.org/knowledge/backtest-dataset-architecture,
 *   https://poly.cognidao.org/knowledge/backtest-dataset-starter-guide,
 *   https://poly.cognidao.org/work/items/task.1791071316
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RN1_WALLET_ADDRESS } from "../../app/src/features/algorithms/market-maker/v0-v1-comparison";
import {
	buildConditionsFilePayload,
	buildDatasetManifest,
	classifyMarketType,
	classifySportClass,
	DATASET_ID_RE,
	DATASET_MANIFESTS_REL_DIR,
	type DatasetFamily,
	DatasetFamilySchema,
	type DatasetManifest,
	DatasetSplitRequestSchema,
	type DatasetTapeRoot,
	listDatasetManifestIds,
	loadVerifiedDatasetManifest,
	type MarketStatusTag,
	type RawDatasetConditionInput,
} from "../../app/src/features/backtest/dataset-manifest";
import {
	auditDatasetManifest,
	auditDatasetManifestDirectory,
} from "../../app/src/features/backtest/dataset-overlap-audit";
import { scanDatasetManifestsDir } from "./verify-dataset-manifests";

const DATA_API_ACTIVITY_URL = "https://data-api.polymarket.com/v2/activity";
const MAX_RN1_RPM = 60;
const ACTIVITY_PAGE_LIMIT = 500;
const DEFAULT_ACTIVITY_MAX_PAGES = 40;
const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; poly-dataset-builder/1.0)";

/** Guard: Data API `/v2/trades` drops maker fills; wallet overlap MUST use `/v2/activity`. */
export function assertActivityEndpointOnly(rawUrl: string): void {
	const parsed = new URL(rawUrl);
	if (parsed.pathname !== "/v2/activity") {
		throw new Error(
			`Refusing non-/v2/activity Data API endpoint: ${parsed.pathname}`,
		);
	}
}

export interface CatalogMetaMarket {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug?: string;
	readonly gameStartTime?: string | null;
	readonly winnerTokenId?: string | null;
	readonly closed?: boolean;
	readonly sportTag?: string | null;
	readonly sportsMarketType?: string | null;
	readonly bootIds?: readonly string[];
	readonly gapAffected?: boolean;
	readonly zeroFill?: boolean;
}

export interface CatalogMetaInput {
	readonly startMs?: number | null;
	readonly endMs?: number | null;
	readonly markets: readonly CatalogMetaMarket[];
}

export function parseRootSpecs(raw: string): DatasetTapeRoot[] {
	const roots: DatasetTapeRoot[] = [];
	for (const part of raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)) {
		const [rootPath = "", objStr, bytesStr, newestAt] = part.split("|");
		const slashIdx = rootPath.indexOf("/");
		if (slashIdx <= 0 || slashIdx === rootPath.length - 1) {
			throw new Error(
				`Invalid --roots entry '${part}': expected '<envPrefix>/<bootId>'`,
			);
		}
		const envPrefix = rootPath.slice(0, slashIdx + 1);
		const bootId = rootPath.slice(slashIdx + 1);
		const entry: DatasetTapeRoot = {
			envPrefix,
			bootId,
			...(objStr ? { objectCount: Number(objStr) } : {}),
			...(bytesStr ? { bytes: Number(bytesStr) } : {}),
			...(newestAt ? { newestAt } : {}),
		};
		roots.push(entry);
	}
	if (roots.length === 0) {
		throw new Error("--roots must contain at least one <envPrefix>/<bootId>");
	}
	return roots;
}

function normalizeIsoOrNull(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Pure selector transforming catalog meta + optional RN1 overlap set + optional
 * bounded first-frame `openingMid` map into unbiased `RawDatasetConditionInput[]`.
 * Never filters or sorts by PnL, winner, or Poly fill outcome.
 */
export function selectConditionsForFamily(params: {
	readonly family: DatasetFamily;
	readonly meta: CatalogMetaInput;
	readonly defaultBootIds: readonly string[];
	readonly openingMids?: Readonly<Record<string, number | null>>;
	readonly rn1OverlapCids?: ReadonlySet<string>;
}): RawDatasetConditionInput[] {
	const byCid = new Map<string, RawDatasetConditionInput>();
	for (const m of params.meta.markets) {
		const cid = m.conditionId.trim().toLowerCase();
		const openingMid = params.openingMids?.[cid] ?? null;
		const validMid =
			typeof openingMid === "number" &&
			Number.isFinite(openingMid) &&
			openingMid >= 0 &&
			openingMid <= 1
				? openingMid
				: null;

		if (params.family === "rn1-overlap") {
			if (!params.rn1OverlapCids?.has(cid)) continue;
		} else if (params.family === "regime-close-games") {
			if (validMid === null || validMid < 0.35 || validMid > 0.65) continue;
		} else if (params.family === "regime-underdog") {
			if (
				validMid === null ||
				!(
					(validMid >= 0.15 && validMid < 0.35) ||
					(validMid > 0.65 && validMid <= 0.85)
				)
			) {
				continue;
			}
		}

		const gameStartTime = normalizeIsoOrNull(m.gameStartTime ?? null);
		const tags = new Set<MarketStatusTag>();
		const isSettled = m.winnerTokenId !== null && m.winnerTokenId !== undefined;
		tags.add(isSettled ? "settled" : "unsettled");
		if (m.gapAffected === true) tags.add("gap_affected");
		if (m.zeroFill === true) tags.add("zero_fill");
		if (gameStartTime === null) tags.add("missing_start_time");

		const bootIds =
			m.bootIds && m.bootIds.length > 0
				? [...m.bootIds]
				: [...params.defaultBootIds];

		const eventSlug = m.eventSlug.trim();
		const marketType = classifyMarketType(
			m.sportsMarketType,
			m.marketSlug,
			eventSlug,
		);
		const sportClass = classifySportClass(m.sportTag, eventSlug);

		const existing = byCid.get(cid);
		if (existing) {
			const mergedBoots = [
				...new Set([...existing.bootIds, ...bootIds]),
			].sort();
			const mergedTags = [
				...new Set([...existing.statusTags, ...tags]),
			].sort() as MarketStatusTag[];
			byCid.set(cid, {
				...existing,
				bootIds: mergedBoots,
				statusTags: mergedTags,
			});
		} else {
			byCid.set(cid, {
				conditionId: cid,
				eventSlug,
				gameStartTime,
				marketType,
				sportClass,
				openingMid: validMid,
				statusTags: [...tags].sort() as MarketStatusTag[],
				bootIds,
			});
		}
	}
	return [...byCid.values()].sort((a, b) =>
		a.conditionId.localeCompare(b.conditionId),
	);
}

async function fetchRn1ActivityCids(params: {
	readonly wallet: string;
	readonly startSec: number;
	readonly endSec: number;
	readonly maxPages: number;
	readonly rpm: number;
}): Promise<{ readonly cids: Set<string>; readonly truncated: boolean }> {
	const delayMs = Math.ceil(
		60_000 / Math.min(MAX_RN1_RPM, Math.max(1, params.rpm)),
	);
	const cids = new Set<string>();
	let cursor: string | null = null;
	let truncated = false;

	for (let page = 0; page < params.maxPages; page++) {
		const url = new URL(DATA_API_ACTIVITY_URL);
		url.searchParams.set("user", params.wallet.toLowerCase());
		url.searchParams.set("type", "TRADE");
		url.searchParams.set("start", String(params.startSec));
		url.searchParams.set("end", String(params.endSec));
		url.searchParams.set("limit", String(ACTIVITY_PAGE_LIMIT));
		if (cursor) url.searchParams.set("cursor", cursor);
		assertActivityEndpointOnly(url.toString());

		const res = await fetch(url, {
			headers: {
				"User-Agent": DEFAULT_USER_AGENT,
				Accept: "application/json",
			},
			signal: AbortSignal.timeout(20_000),
		});
		if (!res.ok) {
			throw new Error(`RN1 /v2/activity HTTP ${res.status}`);
		}
		const body = (await res.json()) as {
			data?: Array<Record<string, unknown>>;
			pagination?: { next_cursor?: string | null; has_more?: boolean };
		};
		const rows = Array.isArray(body.data) ? body.data : [];
		if (rows.length === 0) break;
		for (const row of rows) {
			if (row.type && row.type !== "TRADE") continue;
			const rawCid =
				typeof row.condition_id === "string"
					? row.condition_id
					: typeof row.conditionId === "string"
						? row.conditionId
						: "";
			if (/^0x[0-9a-fA-F]{64}$/.test(rawCid)) {
				cids.add(rawCid.toLowerCase());
			}
		}
		const nextCursor = body.pagination?.next_cursor ?? null;
		const hasMore = body.pagination?.has_more;
		if (hasMore === false) break;
		if (!nextCursor) {
			if (hasMore === true) {
				truncated = true;
			}
			break;
		}
		if (page + 1 >= params.maxPages) {
			truncated = true;
			break;
		}
		cursor = nextCursor;
		await new Promise((r) => setTimeout(r, delayMs));
	}
	return { cids, truncated };
}

function loadRn1ActivityFile(filePath: string): {
	readonly cids: Set<string>;
	readonly truncated: boolean;
} {
	const raw = JSON.parse(readFileSync(filePath, "utf8")) as
		| { cids?: unknown[]; truncated?: boolean }
		| unknown[];
	const list = Array.isArray(raw)
		? raw
		: Array.isArray(raw.cids)
			? raw.cids
			: [];
	const cids = new Set<string>();
	for (const item of list) {
		if (typeof item === "string" && /^0x[0-9a-fA-F]{64}$/.test(item)) {
			cids.add(item.toLowerCase());
		}
	}
	const truncated = !Array.isArray(raw) && raw.truncated === true;
	return { cids, truncated };
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
	const abs = path.resolve(filePath);
	const dir = path.dirname(abs);
	mkdirSync(dir, { recursive: true });
	const tmp = path.join(
		dir,
		`.${path.basename(abs)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
	);
	try {
		writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
			encoding: "utf8",
			flag: "wx",
		});
		renameSync(tmp, abs);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// Best-effort cleanup.
		}
		throw err;
	}
}

function formatManifestSummary(m: DatasetManifest): Record<string, unknown> {
	return {
		datasetId: m.datasetId,
		family: m.family,
		version: m.version,
		manifestSha256: m.manifestSha256,
		roots: m.roots.map((r) => `${r.envPrefix}${r.bootId}`),
		truncated: m.provenance.truncated,
		pnlFiltering: m.provenance.pnlFiltering,
		underSplit: m.splitSpec.underSplit,
		summary: m.summary,
	};
}

function parseFlag(argv: readonly string[], name: string): string | null {
	const idx = argv.indexOf(name);
	if (idx === -1) return null;
	const val = argv[idx + 1];
	if (val === undefined || val.startsWith("--")) {
		throw new Error(`${name} requires a value`);
	}
	return val;
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const repoDir = path.resolve(scriptDir, "../..");
	const manifestsDir =
		parseFlag(argv, "--manifests-dir") ??
		path.join(repoDir, DATASET_MANIFESTS_REL_DIR);

	if (argv.includes("--help") || argv.includes("-h")) {
		console.log(
			[
				"Usage: pnpm exec tsx scripts/quant/build-backtest-dataset.ts <mode> [options]",
				"  --list [--manifests-dir <dir>]",
				"  --inspect <datasetId> [--manifests-dir <dir>]",
				"  --emit-conditions <datasetId> --split <dev|val|lockbox|all> [--confirm-lockbox] --out <path>",
				"  --build --family <family> --dataset-id <id> --version <n> --meta <catalog-meta.json>",
				"          --roots <envPrefix/bootId[|objs|bytes|newestIso],...>",
				"          [--opening-mids <json>] [--activity-json <file> | --fetch-rn1-activity]",
				"          [--rn1-wallet <0x...>] [--since <ISO>] [--until <ISO>] [--max-pages <n>] [--rn1-rpm <1..60>]",
				"          [--seed <n>] [--created-at <ISO>] [--selection-rule <text>] [--out-dir <dir>]",
			].join("\n"),
		);
		return;
	}

	if (argv.includes("--list")) {
		const ids = listDatasetManifestIds(manifestsDir);
		const summaries = ids.map((id) =>
			formatManifestSummary(
				loadVerifiedDatasetManifest(manifestsDir, id).manifest,
			),
		);
		console.log(
			JSON.stringify(
				{ manifestsDir, count: summaries.length, datasets: summaries },
				null,
				2,
			),
		);
		return;
	}

	const inspectId = parseFlag(argv, "--inspect");
	if (inspectId !== null) {
		const { manifestPath, manifest } = loadVerifiedDatasetManifest(
			manifestsDir,
			inspectId,
		);
		console.log(
			JSON.stringify(
				{ ok: true, manifestPath, ...formatManifestSummary(manifest) },
				null,
				2,
			),
		);
		return;
	}

	const emitId = parseFlag(argv, "--emit-conditions");
	if (emitId !== null) {
		const splitRaw = parseFlag(argv, "--split") ?? "dev";
		const split = DatasetSplitRequestSchema.parse(splitRaw);
		const outPath = parseFlag(argv, "--out");
		if (!outPath)
			throw new Error("--out <path> is required with --emit-conditions");
		const { manifest } = loadVerifiedDatasetManifest(manifestsDir, emitId);
		const payload = buildConditionsFilePayload(manifest, split, {
			confirmLockbox: argv.includes("--confirm-lockbox"),
		});
		writeJsonAtomic(outPath, payload);
		console.log(
			JSON.stringify({
				ok: true,
				outPath: path.resolve(outPath),
				datasetId: payload.datasetId,
				split: payload.split,
				manifestSha256: payload.manifestSha256,
				conditionsCount: payload.conditions.length,
			}),
		);
		return;
	}

	if (!argv.includes("--build")) {
		throw new Error(
			"Specify one mode: --list, --inspect, --emit-conditions, or --build",
		);
	}

	const family = DatasetFamilySchema.parse(parseFlag(argv, "--family"));
	const datasetId = parseFlag(argv, "--dataset-id") ?? "";
	if (!DATASET_ID_RE.test(datasetId)) {
		throw new Error("--dataset-id must match ^[a-z0-9][a-z0-9-]{0,63}$");
	}
	const version = Number(parseFlag(argv, "--version") ?? "1");
	if (!Number.isInteger(version) || version < 1) {
		throw new Error("--version must be a positive integer");
	}
	const metaPath = parseFlag(argv, "--meta");
	if (!metaPath) throw new Error("--meta <catalog-meta.json> is required");
	const rootsRaw = parseFlag(argv, "--roots");
	if (!rootsRaw) throw new Error("--roots <envPrefix/bootId,...> is required");
	const outDir = parseFlag(argv, "--out-dir") ?? manifestsDir;
	const targetPath = path.join(outDir, family, `${datasetId}.json`);
	if (existsSync(targetPath)) {
		throw new Error(
			`Refusing to overwrite immutable manifest ${targetPath}; bump version instead`,
		);
	}

	const meta = JSON.parse(readFileSync(metaPath, "utf8")) as CatalogMetaInput;
	const roots = parseRootSpecs(rootsRaw);
	const defaultBootIds = roots.map((r) => r.bootId);
	const openingMidsPath = parseFlag(argv, "--opening-mids");
	const openingMids = openingMidsPath
		? (JSON.parse(readFileSync(openingMidsPath, "utf8")) as Record<
				string,
				number | null
			>)
		: undefined;

	const activityJsonPath = parseFlag(argv, "--activity-json");
	const fetchRn1 = argv.includes("--fetch-rn1-activity");
	if (activityJsonPath && fetchRn1) {
		throw new Error("Cannot combine --activity-json and --fetch-rn1-activity");
	}
	let rn1OverlapCids: Set<string> | undefined;
	let truncated = false;
	let source:
		| "r2_catalog_meta"
		| "r2_plus_data_api_activity"
		| "synthetic_fixture_test_only" = "r2_catalog_meta";
	let targetWallet: string | undefined;

	const sinceIso = parseFlag(argv, "--since");
	const untilIso = parseFlag(argv, "--until");
	const windowStartIso =
		normalizeIsoOrNull(sinceIso) ??
		(typeof meta.startMs === "number"
			? new Date(meta.startMs).toISOString()
			: null);
	const windowEndIso =
		normalizeIsoOrNull(untilIso) ??
		(typeof meta.endMs === "number"
			? new Date(meta.endMs).toISOString()
			: null);

	if (activityJsonPath) {
		const loaded = loadRn1ActivityFile(activityJsonPath);
		rn1OverlapCids = loaded.cids;
		truncated = loaded.truncated;
		source = "r2_plus_data_api_activity";
		targetWallet = (
			parseFlag(argv, "--rn1-wallet") ?? RN1_WALLET_ADDRESS
		).toLowerCase();
	} else if (fetchRn1) {
		if (!windowStartIso || !windowEndIso) {
			throw new Error(
				"--since and --until (or meta.startMs/endMs) required for --fetch-rn1-activity",
			);
		}
		targetWallet = (
			parseFlag(argv, "--rn1-wallet") ?? RN1_WALLET_ADDRESS
		).toLowerCase();
		const maxPages = Number(
			parseFlag(argv, "--max-pages") ?? String(DEFAULT_ACTIVITY_MAX_PAGES),
		);
		const rpm = Number(parseFlag(argv, "--rn1-rpm") ?? String(MAX_RN1_RPM));
		const fetched = await fetchRn1ActivityCids({
			wallet: targetWallet,
			startSec: Math.floor(Date.parse(windowStartIso) / 1000),
			endSec: Math.ceil(Date.parse(windowEndIso) / 1000),
			maxPages,
			rpm,
		});
		rn1OverlapCids = fetched.cids;
		truncated = fetched.truncated;
		source = "r2_plus_data_api_activity";
	} else if (family === "rn1-overlap") {
		throw new Error(
			"family 'rn1-overlap' requires --activity-json or --fetch-rn1-activity",
		);
	}

	const items = selectConditionsForFamily({
		family,
		meta,
		defaultBootIds,
		...(openingMids !== undefined ? { openingMids } : {}),
		...(rn1OverlapCids !== undefined ? { rn1OverlapCids } : {}),
	});
	if (items.length === 0) {
		throw new Error(`Zero conditions matched family '${family}'`);
	}

	const seed = Number(parseFlag(argv, "--seed") ?? "0");
	const createdAt =
		normalizeIsoOrNull(parseFlag(argv, "--created-at")) ??
		new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
	const selectionRule =
		parseFlag(argv, "--selection-rule") ??
		`family=${family};pnlFiltering=false`;

	const manifest = buildDatasetManifest({
		datasetId,
		family,
		version,
		createdAt,
		roots,
		provenance: {
			source,
			...(targetWallet ? { targetWallet } : {}),
			windowStartIso,
			windowEndIso,
			truncated,
			samplingSeed: seed,
			selectionRule,
			pnlFiltering: false,
		},
		items,
	});

	const singleAudit = auditDatasetManifest(manifest);
	if (!singleAudit.ok) {
		const summary = singleAudit.findings
			.filter((f) => f.severity === "error")
			.map((f) => `${f.code}: ${f.message}`)
			.join("; ");
		throw new Error(`Refusing to write leaky manifest: ${summary}`);
	}

	const existingScan = scanDatasetManifestsDir(outDir, {
		allowMissingDir: true,
	});
	if (!existingScan.ok) {
		const summary = [
			...existingScan.scanErrors,
			...existingScan.audit.findings.filter((f) => f.severity === "error"),
		]
			.map((f) => `${f.code}: ${f.message}`)
			.join("; ");
		throw new Error(
			`Refusing to write manifest while existing dir fails verification: ${summary}`,
		);
	}
	const dirAudit = auditDatasetManifestDirectory([
		...existingScan.manifests,
		manifest,
	]);
	if (!dirAudit.ok) {
		const summary = dirAudit.findings
			.filter((f) => f.severity === "error")
			.map((f) => `${f.code}: ${f.message}`)
			.join("; ");
		throw new Error(
			`Refusing to write manifest due to cross-manifest audit failure: ${summary}`,
		);
	}

	writeJsonAtomic(targetPath, manifest);
	console.log(
		JSON.stringify(
			{
				ok: true,
				manifestPath: targetPath,
				...formatManifestSummary(manifest),
			},
			null,
			2,
		),
	);
}

const isEntrypoint =
	process.argv[1] !== undefined &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
	main().catch((err: unknown) => {
		console.error(
			JSON.stringify({
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			}),
		);
		process.exit(1);
	});
}
