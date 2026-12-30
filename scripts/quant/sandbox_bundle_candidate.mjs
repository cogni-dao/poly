#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Defense-in-depth static pre-bundler for hosted backtest `candidatePatch` runs
 * executed under Node 22 `--permission` mode (bug.5347).
 *
 * Static `onResolve` filtering is defense-in-depth only; runtime containment
 * rests on Node 22 `--permission` (dynamic `import("data:...")`,
 * `process.getBuiltinModule(...)`, and `globalThis.fetch` bypass static bundling).
 *
 * Residual threat model (when `euid != 0` prevents `drop_uid`):
 *   - Isolated: `/proc/<pid>/environ` secrets, host FS, child processes, workers,
 *     native addons (`dlopen`), `inspector`, and `module.register`.
 *   - Not isolated (accepted for grant-gated `poly.backtest:run`): same-UID
 *     `process.kill` (self-DoS; PID 1 `execd` is immune to unhandled
 *     SIGTERM/SIGKILL, though a handled SIGTERM could trigger graceful exit),
 *     outbound/loopback TCP (`execd` requires unreadable `EXECD_ACCESS_TOKEN`),
 *     same-UID Unix sockets (none carry secrets in `node-template-sandbox`),
 *     and runtime `node:vm`/`node:v8` via `process.getBuiltinModule` (clean heap
 *     under `env -i`; cannot bypass `--permission` FS/child/worker denials).
 *
 * Exit codes:
 *   0  - ok (JSON emitted to stdout)
 *   10 - patch_outside_allowlist
 *   11 - patch_apply_failed
 */

import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";

const EXIT_ALLOWLIST = 10;
const EXIT_APPLY = 11;
const POLICY_TAG = "[POLICY]";

const ALLOWED_ENTRIES = new Set(["scripts/quant/catalog-replay.ts"]);

const ALLOWED_EXTS = new Set([
	".ts",
	".tsx",
	".mts",
	".js",
	".mjs",
	".cjs",
	".json",
]);

const BUILTINS = new Set(
	builtinModules.flatMap((m) =>
		m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`],
	),
);

const BANNED_BUILTINS = new Set(
	[
		"inspector",
		"inspector/promises",
		"worker_threads",
		"v8",
		"vm",
		"cluster",
		"repl",
		"trace_events",
		"module",
		"wasi",
	].flatMap((m) => [m, `node:${m}`]),
);

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SECRET_PATTERNS = [
	/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{30,})\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/(?:POLY_TAPE_S3_(?:READ|WRITE)_(?:KEY_ID|SECRET)|SANDBOX_EXECD_TOKEN|EXECD_ACCESS_TOKEN|NODE_AI_OPERATOR_KEY|GH_TOKEN|GITHUB_TOKEN|COGNI_NODE_API_KEY|DATABASE_URL|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN)["']?\s*[:=]\s*\S+/gi,
	/Bearer\s+[A-Za-z0-9._-]{16,}/gi,
];

function scrubMessage(raw) {
	let out = String(raw ?? "");
	for (const pat of SECRET_PATTERNS) {
		out = out.replace(pat, "[REDACTED]");
	}
	return out.replace(/\s+/g, " ").trim().slice(0, 400);
}

function fail(exitCode, errorCode, message) {
	process.stderr.write(
		`${JSON.stringify({ errorCode, message: scrubMessage(message) })}\n`,
	);
	process.exit(exitCode);
}

function parseArgs(argv) {
	const out = { repo: "", nodeCache: "", entry: "", outFile: "" };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const val = argv[i + 1];
		if (!val || val.startsWith("--")) {
			fail(EXIT_APPLY, "patch_apply_failed", `missing value for ${flag}`);
		}
		if (flag === "--repo") out.repo = val;
		else if (flag === "--node-cache") out.nodeCache = val;
		else if (flag === "--entry") out.entry = val;
		else if (flag === "--out") out.outFile = val;
		else fail(EXIT_APPLY, "patch_apply_failed", `unknown flag: ${flag}`);
		i += 1;
	}
	if (!out.repo || !out.nodeCache || !out.entry || !out.outFile) {
		fail(
			EXIT_APPLY,
			"patch_apply_failed",
			"usage: sandbox_bundle_candidate.mjs --repo <dir> --node-cache <dir> --entry <rel> --out <file>",
		);
	}
	return out;
}

function assertNoSymlinkFromRoot(rootReal, targetAbs) {
	const rel = path.relative(rootReal, targetAbs);
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`${POLICY_TAG} path escapes allowed root`);
	}
	let cur = rootReal;
	if (rel !== "") {
		for (const seg of rel.split(path.sep)) {
			cur = path.join(cur, seg);
			const st = fs.lstatSync(cur);
			if (st.isSymbolicLink()) {
				throw new Error(`${POLICY_TAG} symlink disallowed in import path`);
			}
		}
	}
	const finalSt = fs.lstatSync(cur);
	if (!finalSt.isFile()) {
		throw new Error(`${POLICY_TAG} resolved import is not a regular file`);
	}
	const real = fs.realpathSync(cur);
	if (real !== targetAbs || !real.startsWith(rootReal + path.sep)) {
		throw new Error(`${POLICY_TAG} resolved import escaped root`);
	}
	return real;
}

function resolveCandidateFile(baseAbs, rootReal) {
	const candidates = [
		baseAbs,
		...[".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json"].map(
			(ext) => baseAbs + ext,
		),
		...["/index.ts", "/index.tsx", "/index.js", "/index.mjs"].map(
			(suffix) => baseAbs + suffix,
		),
	];
	if (baseAbs.endsWith(".js") || baseAbs.endsWith(".mjs")) {
		const stem = baseAbs.replace(/\.(?:m?js)$/, "");
		candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`);
	}
	for (const cand of candidates) {
		let st;
		try {
			st = fs.lstatSync(cand);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) {
			throw new Error(`${POLICY_TAG} symlink disallowed in import path`);
		}
		if (st.isFile()) {
			return assertNoSymlinkFromRoot(rootReal, cand);
		}
	}
	return null;
}

function policyError(message) {
	return { errors: [{ text: `${POLICY_TAG} ${message}` }] };
}

function hasInvalidSpecifierChars(spec) {
	if (!spec || spec.includes("\0")) return true;
	if (spec.includes("?") || spec.includes("#") || spec.includes("\\")) {
		return true;
	}
	if (spec.startsWith("#")) return true;
	if (SCHEME_RE.test(spec) && !spec.startsWith("node:")) return true;
	return false;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (!ALLOWED_ENTRIES.has(args.entry)) {
		fail(
			EXIT_ALLOWLIST,
			"patch_outside_allowlist",
			`disallowed bundle entry: ${args.entry}`,
		);
	}

	let repoReal;
	let nodeCacheReal;
	let entryReal;
	let zodReal;
	let esbuild;
	try {
		repoReal = fs.realpathSync(args.repo);
		nodeCacheReal = fs.realpathSync(args.nodeCache);
		const entryAbs = path.join(repoReal, args.entry);
		entryReal = assertNoSymlinkFromRoot(repoReal, entryAbs);
		const cacheReq = createRequire(path.join(nodeCacheReal, "package.json"));
		const tsxPkg = cacheReq.resolve("tsx/package.json");
		esbuild = createRequire(tsxPkg)("esbuild");
		const zodPkg = cacheReq.resolve("zod/package.json");
		zodReal = fs.realpathSync(path.dirname(zodPkg));
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const isPolicy = msg.includes(POLICY_TAG);
		fail(
			isPolicy ? EXIT_ALLOWLIST : EXIT_APPLY,
			isPolicy ? "patch_outside_allowlist" : "patch_apply_failed",
			msg,
		);
	}

	const marketMakerReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"market-maker",
	);
	const rewardsMakerReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"rewards-maker",
	);
	const metarLockReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"metar-lock",
	);
	const rewardsRankerReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"selectors",
		"rewards-ranker",
	);
	const marketClassifierReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"selectors",
		"market-classifier",
	);
	const metarWeatherRankerReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"selectors",
		"metar-weather-ranker",
	);
	const contractReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"contract.ts",
	);
	const marketTracePositionReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"algorithms",
		"market-trace-position.ts",
	);
	const marketFeaturesReal = path.join(
		repoReal,
		"app",
		"src",
		"features",
		"market-features",
	);

	const boundaryPlugin = {
		name: "candidate-boundary",
		setup(build) {
			build.onResolve({ filter: /.*/ }, async (resArgs) => {
				if (resArgs.pluginData?.resolvingZod) {
					return null;
				}
				if (resArgs.namespace !== "" && resArgs.namespace !== "file") {
					return policyError(`disallowed namespace: ${resArgs.namespace}`);
				}
				if (resArgs.kind === "entry-point") {
					let resolved;
					try {
						resolved = assertNoSymlinkFromRoot(
							repoReal,
							path.resolve(resArgs.resolveDir, resArgs.path),
						);
					} catch (err) {
						return policyError(
							err instanceof Error ? err.message : String(err),
						);
					}
					if (resolved !== entryReal) {
						return policyError(`unexpected entry-point: ${resArgs.path}`);
					}
					return { path: entryReal };
				}

				const spec = resArgs.path;
				if (hasInvalidSpecifierChars(spec)) {
					return policyError(`disallowed import specifier: ${spec}`);
				}
				if (BANNED_BUILTINS.has(spec)) {
					return policyError(`banned builtin import: ${spec}`);
				}

				let impReal = "";
				if (resArgs.importer) {
					try {
						impReal = fs.realpathSync(resArgs.importer);
					} catch {
						return policyError(`unresolvable importer: ${resArgs.importer}`);
					}
				}
				const fromMarketMaker = impReal.startsWith(marketMakerReal + path.sep);
				const fromRewardsMaker = impReal.startsWith(
					rewardsMakerReal + path.sep,
				);
				const fromMetarLock = impReal.startsWith(metarLockReal + path.sep);
				const fromRewardsRanker = impReal.startsWith(
					rewardsRankerReal + path.sep,
				);
				const fromMarketClassifier = impReal.startsWith(
					marketClassifierReal + path.sep,
				);
				const fromMetarWeatherRanker = impReal.startsWith(
					metarWeatherRankerReal + path.sep,
				);
				const fromMarketFeatures = impReal.startsWith(
					marketFeaturesReal + path.sep,
				);
				const fromZod = impReal.startsWith(zodReal + path.sep);

				if (spec === "zod" || spec.startsWith("zod/")) {
					if (fromZod) {
						return policyError(`unexpected nested zod import: ${spec}`);
					}
					if (fromRewardsRanker) {
						return policyError(`rewards-ranker disallowed zod import: ${spec}`);
					}
					if (fromMarketClassifier) {
						return policyError(
							`market-classifier disallowed zod import: ${spec}`,
						);
					}
					if (fromMetarWeatherRanker) {
						return policyError(
							`metar-weather-ranker disallowed zod import: ${spec}`,
						);
					}
					if (fromMarketFeatures) {
						return policyError(
							`market-features disallowed zod import: ${spec}`,
						);
					}
					const resolvedZod = await build.resolve(spec, {
						resolveDir: nodeCacheReal,
						kind: resArgs.kind,
						pluginData: { resolvingZod: true },
					});
					if (resolvedZod.errors.length > 0) {
						return { errors: resolvedZod.errors };
					}
					let targetReal;
					try {
						targetReal = assertNoSymlinkFromRoot(
							zodReal,
							fs.realpathSync(resolvedZod.path),
						);
					} catch (err) {
						return policyError(
							err instanceof Error ? err.message : String(err),
						);
					}
					if (!ALLOWED_EXTS.has(path.extname(targetReal))) {
						return policyError(`disallowed zod extension: ${targetReal}`);
					}
					return { path: targetReal };
				}

				if (BUILTINS.has(spec)) {
					if (fromZod) {
						return policyError(`zod attempted builtin import: ${spec}`);
					}
					if (fromMarketMaker && spec !== "crypto" && spec !== "node:crypto") {
						return policyError(
							`market-maker disallowed builtin import: ${spec}`,
						);
					}
					if (fromRewardsMaker) {
						return policyError(
							`rewards-maker disallowed builtin import: ${spec}`,
						);
					}
					if (fromMetarLock) {
						return policyError(`metar-lock disallowed builtin import: ${spec}`);
					}
					if (fromRewardsRanker) {
						return policyError(
							`rewards-ranker disallowed builtin import: ${spec}`,
						);
					}
					if (fromMarketClassifier) {
						return policyError(
							`market-classifier disallowed builtin import: ${spec}`,
						);
					}
					if (fromMetarWeatherRanker) {
						return policyError(
							`metar-weather-ranker disallowed builtin import: ${spec}`,
						);
					}
					if (fromMarketFeatures) {
						return policyError(
							`market-features disallowed builtin import: ${spec}`,
						);
					}
					return {
						path: spec.startsWith("node:") ? spec : `node:${spec}`,
						external: true,
					};
				}

				if (!spec.startsWith("./") && !spec.startsWith("../")) {
					return policyError(`disallowed bare or absolute import: ${spec}`);
				}

				const rootForImport = fromZod ? zodReal : repoReal;
				const absTarget = path.resolve(resArgs.resolveDir, spec);
				const relToRoot = path.relative(rootForImport, absTarget);
				if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
					return policyError(`import escapes allowed root: ${spec}`);
				}
				let targetReal;
				try {
					targetReal = resolveCandidateFile(absTarget, rootForImport);
				} catch (err) {
					return policyError(err instanceof Error ? err.message : String(err));
				}
				if (!targetReal) {
					return { errors: [{ text: `unresolvable import: ${spec}` }] };
				}
				if (!ALLOWED_EXTS.has(path.extname(targetReal))) {
					return policyError(
						`disallowed import extension: ${path.extname(targetReal)}`,
					);
				}
				if (fromMarketMaker) {
					if (
						!targetReal.startsWith(marketMakerReal + path.sep) &&
						!targetReal.startsWith(marketFeaturesReal + path.sep) &&
						targetReal !== contractReal &&
						targetReal !== marketTracePositionReal
					) {
						return policyError(
							`market-maker import escapes allowlist: ${spec}`,
						);
					}
				} else if (fromRewardsMaker) {
					if (
						!targetReal.startsWith(rewardsMakerReal + path.sep) &&
						!targetReal.startsWith(marketFeaturesReal + path.sep) &&
						targetReal !== contractReal &&
						targetReal !== marketTracePositionReal
					) {
						return policyError(
							`rewards-maker import escapes allowlist: ${spec}`,
						);
					}
				} else if (fromMarketFeatures) {
					if (!targetReal.startsWith(marketFeaturesReal + path.sep)) {
						return policyError(
							`market-features import escapes allowlist: ${spec}`,
						);
					}
				} else if (fromMetarLock) {
					if (
						!targetReal.startsWith(metarLockReal + path.sep) &&
						targetReal !== contractReal &&
						targetReal !== marketTracePositionReal
					) {
						return policyError(`metar-lock import escapes allowlist: ${spec}`);
					}
				} else if (fromRewardsRanker) {
					if (
						!targetReal.startsWith(rewardsRankerReal + path.sep) &&
						!targetReal.startsWith(marketClassifierReal + path.sep)
					) {
						return policyError(
							`rewards-ranker import escapes allowlist: ${spec}`,
						);
					}
				} else if (fromMarketClassifier) {
					if (!targetReal.startsWith(marketClassifierReal + path.sep)) {
						return policyError(
							`market-classifier import escapes allowlist: ${spec}`,
						);
					}
				} else if (fromMetarWeatherRanker) {
					if (!targetReal.startsWith(metarWeatherRankerReal + path.sep)) {
						return policyError(
							`metar-weather-ranker import escapes allowlist: ${spec}`,
						);
					}
				} else if (fromZod) {
					if (!targetReal.startsWith(zodReal + path.sep)) {
						return policyError(`zod relative import escaped package: ${spec}`);
					}
				} else if (!targetReal.startsWith(repoReal + path.sep)) {
					return policyError(`import escapes candidate repo: ${spec}`);
				}
				return { path: targetReal };
			});
		},
	};

	let result;
	try {
		result = await esbuild.build({
			entryPoints: [entryReal],
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node22",
			tsconfigRaw: "{}",
			absWorkingDir: repoReal,
			write: false,
			logLevel: "silent",
			plugins: [boundaryPlugin],
		});
	} catch (err) {
		const errs = Array.isArray(err?.errors) ? err.errors : [];
		const joined =
			errs.length > 0
				? errs.map((e) => e?.text ?? String(e)).join("; ")
				: err instanceof Error
					? err.message
					: String(err);
		const isPolicy = joined.includes(POLICY_TAG);
		fail(
			isPolicy ? EXIT_ALLOWLIST : EXIT_APPLY,
			isPolicy ? "patch_outside_allowlist" : "patch_apply_failed",
			joined.replaceAll(POLICY_TAG, "").trim(),
		);
	}

	const outputFile = result.outputFiles?.[0];
	if (!outputFile) {
		fail(EXIT_APPLY, "patch_apply_failed", "esbuild produced no output bundle");
	}

	const outAbs = path.resolve(args.outFile);
	const outDir = path.dirname(outAbs);
	fs.mkdirSync(outDir, { recursive: true });
	const tmpPath = path.join(
		outDir,
		`.${path.basename(outAbs)}.${process.pid}.tmp`,
	);
	try {
		fs.writeFileSync(tmpPath, outputFile.contents, { mode: 0o644 });
		fs.renameSync(tmpPath, outAbs);
	} catch (err) {
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {}
		fail(
			EXIT_APPLY,
			"patch_apply_failed",
			err instanceof Error ? err.message : String(err),
		);
	}

	process.stdout.write(
		`${JSON.stringify({
			ok: true,
			entry: args.entry,
			out: outAbs,
			bytes: outputFile.contents.length,
		})}\n`,
	);
}

main().catch((err) => {
	fail(
		EXIT_APPLY,
		"patch_apply_failed",
		err instanceof Error ? err.message : String(err),
	);
});
