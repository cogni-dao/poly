#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/verify-dataset-manifests`
 * Purpose: Fail-closed CLI and strict `lstatSync` recursive scanner verifying
 *   all git-stored backtest manifests under `datasets/manifests/<family>/<dataset-id>.json`
 *   (story.5071 / task.1791071414).
 * Scope: Rejects symlinks, unexpected files/nesting outside `<family>/<datasetId>.json`
 *   (except root `README.md`), invalid/unparseable JSON, SHA-256 mismatches,
 *   path/content mismatches, and any overlap/chronology/lockbox audit errors.
 *   Exits 0 cleanly when clean or README-only; exits 1 on any violation.
 * Links: https://poly.cognidao.org/knowledge/backtest-dataset-architecture,
 *   https://poly.cognidao.org/work/items/story.5071,
 *   https://poly.cognidao.org/work/items/task.1791071414
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATASET_ID_RE,
	DATASET_MANIFESTS_REL_DIR,
	DatasetFamilySchema,
	type DatasetManifest,
	DatasetManifestSchema,
} from "../../app/src/features/backtest/dataset-manifest";
import {
	auditDatasetManifestDirectory,
	type DatasetAuditFinding,
	type DatasetDirectoryAuditReport,
} from "../../app/src/features/backtest/dataset-overlap-audit";

export interface DatasetManifestScanResult {
	readonly ok: boolean;
	readonly dirPath: string;
	readonly manifests: readonly DatasetManifest[];
	readonly scanErrors: readonly DatasetAuditFinding[];
	readonly audit: DatasetDirectoryAuditReport;
}

const VALID_FAMILIES = new Set<string>(DatasetFamilySchema.options);

/**
 * Strictly scan `<dirPath>` using `lstatSync` without following symlinks.
 * Allows ONLY root `README.md` (regular file) and `<family>/<datasetId>.json`
 * (regular directory + regular `.json` file matching `DATASET_ID_RE`).
 */
export function scanDatasetManifestsDir(
	dirPath: string,
	options: { readonly allowMissingDir?: boolean } = {},
): DatasetManifestScanResult {
	const scanErrors: DatasetAuditFinding[] = [];
	const manifests: DatasetManifest[] = [];

	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(dirPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" && options.allowMissingDir === true) {
			const audit = auditDatasetManifestDirectory([]);
			return { ok: true, dirPath, manifests: [], scanErrors: [], audit };
		}
		scanErrors.push({
			code: "MANIFEST_ROOT_UNREADABLE",
			severity: "error",
			message: `manifests directory '${dirPath}' is missing or unreadable`,
		});
		return {
			ok: false,
			dirPath,
			manifests: [],
			scanErrors,
			audit: auditDatasetManifestDirectory([]),
		};
	}

	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		scanErrors.push({
			code: "MANIFEST_ROOT_INVALID",
			severity: "error",
			message: `manifests root '${dirPath}' must be a real directory (not a symlink or file)`,
		});
		return {
			ok: false,
			dirPath,
			manifests: [],
			scanErrors,
			audit: auditDatasetManifestDirectory([]),
		};
	}

	const rootEntries = readdirSync(dirPath).sort((a, b) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	for (const entryName of rootEntries) {
		const entryPath = path.join(dirPath, entryName);
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(entryPath);
		} catch {
			scanErrors.push({
				code: "ENTRY_STAT_FAILED",
				severity: "error",
				message: `cannot lstat '${entryName}'`,
			});
			continue;
		}
		if (st.isSymbolicLink()) {
			scanErrors.push({
				code: "SYMLINK_FORBIDDEN",
				severity: "error",
				message: `symlink forbidden under manifests dir: '${entryName}'`,
			});
			continue;
		}
		if (entryName === "README.md") {
			if (!st.isFile()) {
				scanErrors.push({
					code: "INVALID_README",
					severity: "error",
					message: "root README.md must be a regular file",
				});
			}
			continue;
		}
		if (!st.isDirectory()) {
			scanErrors.push({
				code: "UNEXPECTED_ROOT_FILE",
				severity: "error",
				message: `unexpected file in manifests root: '${entryName}'`,
			});
			continue;
		}
		if (!VALID_FAMILIES.has(entryName)) {
			scanErrors.push({
				code: "UNKNOWN_FAMILY_DIR",
				severity: "error",
				message: `unexpected family directory: '${entryName}'`,
			});
			continue;
		}

		const famEntries = readdirSync(entryPath).sort((a, b) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		for (const fileName of famEntries) {
			const rel = `${entryName}/${fileName}`;
			const filePath = path.join(entryPath, fileName);
			let fst: ReturnType<typeof lstatSync>;
			try {
				fst = lstatSync(filePath);
			} catch {
				scanErrors.push({
					code: "ENTRY_STAT_FAILED",
					severity: "error",
					message: `cannot lstat '${rel}'`,
				});
				continue;
			}
			if (fst.isSymbolicLink()) {
				scanErrors.push({
					code: "SYMLINK_FORBIDDEN",
					severity: "error",
					message: `symlink forbidden under manifests dir: '${rel}'`,
				});
				continue;
			}
			if (!fst.isFile()) {
				scanErrors.push({
					code: "UNEXPECTED_NESTING",
					severity: "error",
					message: `only regular <datasetId>.json files allowed inside '${entryName}/': found '${rel}'`,
				});
				continue;
			}
			if (!fileName.endsWith(".json")) {
				scanErrors.push({
					code: "UNEXPECTED_FILE_EXT",
					severity: "error",
					message: `only .json manifests allowed inside '${entryName}/': found '${rel}'`,
				});
				continue;
			}
			const stem = fileName.slice(0, -".json".length);
			if (!DATASET_ID_RE.test(stem)) {
				scanErrors.push({
					code: "INVALID_MANIFEST_FILENAME",
					severity: "error",
					message: `manifest filename stem '${stem}' does not match DATASET_ID_RE in '${rel}'`,
				});
				continue;
			}

			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(readFileSync(filePath, "utf8"));
			} catch {
				scanErrors.push({
					code: "INVALID_JSON",
					severity: "error",
					message: `failed to parse JSON in '${rel}'`,
				});
				continue;
			}

			const parsed = DatasetManifestSchema.safeParse(parsedJson);
			if (!parsed.success) {
				const issue = parsed.error.issues[0];
				scanErrors.push({
					code: "SCHEMA_OR_HASH_INVALID",
					severity: "error",
					datasetId: stem,
					message: `invalid manifest '${rel}': ${issue?.path.join(".") || "manifest"}: ${issue?.message ?? "schema error"}`,
				});
				continue;
			}

			if (parsed.data.family !== entryName) {
				scanErrors.push({
					code: "PATH_FAMILY_MISMATCH",
					severity: "error",
					datasetId: parsed.data.datasetId,
					message: `manifest '${rel}' declares family '${parsed.data.family}'`,
				});
				continue;
			}
			if (parsed.data.datasetId !== stem) {
				scanErrors.push({
					code: "PATH_DATASET_ID_MISMATCH",
					severity: "error",
					datasetId: parsed.data.datasetId,
					message: `manifest '${rel}' declares datasetId '${parsed.data.datasetId}'`,
				});
				continue;
			}

			manifests.push(parsed.data);
		}
	}

	const audit = auditDatasetManifestDirectory(manifests);
	return {
		ok: scanErrors.length === 0 && audit.ok,
		dirPath,
		manifests,
		scanErrors,
		audit,
	};
}

export function verifyDatasetManifestsDir(
	dirPath: string,
): Omit<DatasetManifestScanResult, "manifests"> {
	const result = scanDatasetManifestsDir(dirPath);
	return {
		ok: result.ok,
		dirPath: result.dirPath,
		scanErrors: result.scanErrors,
		audit: result.audit,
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
	const dirPath =
		parseFlag(argv, "--manifests-dir") ??
		path.join(repoDir, DATASET_MANIFESTS_REL_DIR);

	const result = verifyDatasetManifestsDir(dirPath);
	const payload = {
		ok: result.ok,
		dirPath: result.dirPath,
		manifestCount: result.audit.manifestCount,
		scanErrors: result.scanErrors,
		findings: result.audit.findings,
	};
	if (!result.ok) {
		console.error(JSON.stringify(payload, null, 2));
		process.exit(1);
	}
	console.log(JSON.stringify(payload, null, 2));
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
