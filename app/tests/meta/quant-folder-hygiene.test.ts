// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/meta/quant-folder-hygiene`
 * Purpose: Prevent `scripts/quant/` from regressing into a dumping ground of one-off
 *   spike scripts and prevent orphaned `app/src/adapters/server/market-data/*.ts`
 *   modules from landing without a live or paper caller (`WIRE_OR_DELETE`).
 * Scope: Source-level conformance across `scripts/quant/` and `app/src/adapters/server/market-data/`.
 * Invariants:
 *   - `NO_NEW_TOP_LEVEL_QUANT_FILES`: top-level files in `scripts/quant/` are frozen to `ALLOWED_TOP_LEVEL_FILES`.
 *   - `ONLY_LIB_SUBDIR`: `scripts/quant/lib/` is the sole subdirectory; each file is `<= 1,200 LOC`, relative `./` (or `../../../app/src/features/`) imports only, no probe-name prefixes.
 *   - `MARKET_DATA_WIRE_OR_DELETE`: every module in `app/src/adapters/server/market-data/*.ts` has `>= 1` non-test importer in `app/src/` (or an unexpired grandfathered TTL).
 * Links: scripts/quant/AGENTS.md, scripts/quant/lib/index.ts, work/items/task.1791071439
 * @internal
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const QUANT_DIR = path.join(REPO_ROOT, "scripts/quant");
const QUANT_LIB_DIR = path.join(QUANT_DIR, "lib");
const MARKET_DATA_DIR = path.join(
	REPO_ROOT,
	"app/src/adapters/server/market-data",
);
const APP_SRC_DIR = path.join(REPO_ROOT, "app/src");

/** Frozen allowlist of runners, operational CLIs, runner tests, and shims. */
const ALLOWED_TOP_LEVEL_FILES = new Set([
	"AGENTS.md",
	"backtest-accuracy-lib.ts",
	"backtest-lineage-read.ts",
	"bind-algo-net-pnl-kpi.ts",
	"build-backtest-dataset.ts",
	"calibrate-backtest-accuracy.ts",
	"cancel-latency-read.ts",
	"capture-game.mjs",
	"capture-game.test.mjs",
	"capture-ws-frames.mjs",
	"catalog-replay-lib.ts",
	"catalog-replay.ts",
	"catalog_replay_meta.py",
	"crypto-fair-value-parity.ts",
	"evaluate-fair-value-models.ts",
	"export-live-orders-for-replay.ts",
	"external-signals.ts",
	"ingest-twin-replay.ts",
	"maker-preset-drafts.ts",
	"maker-quant-health-read.ts",
	"maker-scorecard.ts",
	"market-delta-oracle.py",
	"market-selector-snapshot.ts",
	"paper-example.json",
	"paper-experiments.mjs",
	"paper-experiments.test.mjs",
	"paper-runner.mjs",
	"paper-runner.test.mjs",
	"planner-replay-lib.ts",
	"planner-replay-runs.ts",
	"planner-replay-tape.py",
	"planner-replay.ts",
	"polymarket-research-lib.ts",
	"replay-config.ts",
	"rewards-scoring.ts",
	"rn1-vs-poly-game.ts",
	"run-sandbox-backtest.sh",
	"run-sandbox-research.sh",
	"sandbox-backtest-run.ts",
	"sandbox-research-run.ts",
	"sandbox_backtest_cache.py",
	"sandbox_bundle_candidate.mjs",
	"sandbox_bundle_research.mjs",
	"sandbox_patch_guard.py",
	"sandbox_tape_sync.py",
	"shadow-non-sports-flb.ts",
	"test_catalog_replay_meta.py",
	"test_planner_replay_tape.py",
	"test_planner_replay_tape_spill.py",
	"test_run_sandbox_backtest.py",
	"test_sandbox_backtest_cache.py",
	"test_sandbox_patch_guard.py",
	"test_sandbox_tape_sync.py",
	"v0-vs-v1-compare.ts",
	"verify-dataset-manifests.ts",
	"weather-metar-lock-planner.ts",
	"weather-metar-research.ts",
]);

const ALLOWED_SUBDIRS = new Set(["lib"]);

const FORBIDDEN_LIB_NAME_RE =
	/^(?:analyze[_-]|backtest[_-]|shadow[_-]|go1000[_-]|rn1[_-]|wallet-archaeology[_-]|spike[_-]|probe[_-]|regime-classifier-audit|weather-metar-r2-audit)|audit/i;

const ORPHAN_GRANDFATHER: Readonly<
	Record<string, { readonly item: string; readonly deadlineIso: string }>
> = {};

function collectFilesRecursive(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) out.push(...collectFilesRecursive(full));
		else if (st.isFile()) out.push(full);
	}
	return out;
}

describe("scripts/quant/ folder hygiene", () => {
	it("freezes top-level files to the allowlist and allows only lib/ subdir", () => {
		const entries = readdirSync(QUANT_DIR);
		const unexpectedFiles: string[] = [];
		const unexpectedDirs: string[] = [];
		for (const name of entries) {
			const st = statSync(path.join(QUANT_DIR, name));
			if (st.isDirectory()) {
				if (!ALLOWED_SUBDIRS.has(name)) unexpectedDirs.push(name);
			} else if (st.isFile()) {
				if (!ALLOWED_TOP_LEVEL_FILES.has(name)) unexpectedFiles.push(name);
			}
		}
		expect(
			unexpectedFiles,
			"New top-level scripts/quant/ files are forbidden. Run ephemeral probes inline via scripts/quant/sandbox-research-run.ts --file importing ./lib/index.",
		).toEqual([]);
		expect(
			unexpectedDirs,
			"Only scripts/quant/lib/ is allowed under scripts/quant/.",
		).toEqual([]);
	});

	it("keeps scripts/quant/lib/ modular, relative-only, and free of probe names", () => {
		const libEntries = readdirSync(QUANT_LIB_DIR);
		expect(libEntries.length).toBeGreaterThan(0);
		const violations: string[] = [];
		for (const name of libEntries) {
			const full = path.join(QUANT_LIB_DIR, name);
			if (!statSync(full).isFile()) {
				violations.push(`${name}: nested directory disallowed in lib/`);
				continue;
			}
			if (!name.endsWith(".ts")) {
				violations.push(`${name}: only .ts modules are allowed in lib/`);
				continue;
			}
			if (FORBIDDEN_LIB_NAME_RE.test(name)) {
				violations.push(`${name}: matches forbidden one-off probe naming`);
			}
			const content = readFileSync(full, "utf8");
			const loc = content.split("\n").length;
			if (loc > 1200) {
				violations.push(`${name}: ${loc} LOC exceeds 1,200 LOC ceiling`);
			}
			const importSpecRe =
				/(?:(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
			const featuresDirPrefix =
				path.join(REPO_ROOT, "app/src/features") + path.sep;
			for (const match of content.matchAll(importSpecRe)) {
				const spec = match[1] ?? "";
				if (spec.startsWith("@/")) {
					violations.push(
						`${name}: @/ alias forbidden (${spec}; use relative ./ or ../../../app/src/features/ imports)`,
					);
				} else if (spec.startsWith("../")) {
					const resolved = path.resolve(QUANT_LIB_DIR, spec);
					if (!resolved.startsWith(featuresDirPrefix)) {
						violations.push(
							`${name}: parent-dir escape forbidden (${spec}; only app/src/features/ or ./ allowed)`,
						);
					}
				}
			}
		}
		expect(violations).toEqual([]);
	});
});

function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
}

function escapeRe(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractModuleSpecifiers(source: string): string[] {
	const cleaned = stripComments(source);
	const specs: string[] = [];
	const re =
		/(?:(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(re)) {
		const spec = match[1];
		if (spec) specs.push(spec);
	}
	return specs;
}

describe("app/src/adapters/server/market-data/ WIRE_OR_DELETE", () => {
	it("requires >= 1 non-test importer in app/src/ (or unexpired grandfather TTL)", () => {
		const allSrcFiles = collectFilesRecursive(APP_SRC_DIR).filter(
			(f) =>
				/\.(?:ts|tsx|mjs|js)$/.test(f) &&
				!/\.(?:test|spec)\.(?:ts|tsx|mjs|js)$/.test(f),
		);
		const specifiersByFile = new Map(
			allSrcFiles.map((f) => [
				f,
				extractModuleSpecifiers(readFileSync(f, "utf8")),
			]),
		);
		const modules = readdirSync(MARKET_DATA_DIR).filter(
			(name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
		);
		const nowMs = Date.now();
		const orphans: string[] = [];
		const expired: string[] = [];

		for (const mod of modules) {
			const stem = mod.replace(/\.ts$/, "");
			const selfPath = path.join(MARKET_DATA_DIR, mod);
			const targetRe = new RegExp(
				`/${escapeRe(stem)}(?:\\.(?:ts|tsx|js|mjs))?$`,
			);
			const importers = allSrcFiles.filter((f) => {
				if (f === selfPath) return false;
				const specs = specifiersByFile.get(f) ?? [];
				return specs.some((spec) => targetRe.test(spec));
			});
			if (importers.length === 0) {
				const gf = ORPHAN_GRANDFATHER[mod];
				if (!gf) {
					orphans.push(mod);
				} else if (nowMs > Date.parse(gf.deadlineIso)) {
					expired.push(`${mod} (${gf.item}, expired ${gf.deadlineIso})`);
				}
			}
		}
		expect(
			orphans,
			"Unwired market-data modules must be wired in the same PR or deleted (poly-first-principles §3.20b).",
		).toEqual([]);
		expect(
			expired,
			"Grandfathered orphan TTL expired — wire or delete.",
		).toEqual([]);
	});
});
