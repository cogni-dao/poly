// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/quant/sandbox-research`
 * Purpose: Security and preflight unit tests for `sandbox_bundle_research.mjs`,
 *   real Node 22 `--permission` containment, and `sandbox-research-run.ts` CLI
 *   (`task.1791071425`).
 * Scope: Uses temp dirs only; zero network calls.
 * Invariants: NODE_PERMISSION_ONLY, global child_process ban, NO_SECRETS_IN_OUTPUT.
 * Links: scripts/quant/sandbox_bundle_research.mjs, scripts/quant/sandbox-research-run.ts
 * @internal
 */

import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createSandboxResearchCapability,
	RESEARCH_LAUNCH_COMMAND,
	RESEARCH_LIST_COMMAND,
	RESEARCH_OUTPUT_CHUNK_COMMAND,
	RESEARCH_STATUS_COMMAND,
	RESEARCH_STOP_COMMAND,
} from "@/bootstrap/capabilities/sandbox-research";
import {
	MAX_RESEARCH_RESULT_JSON_BYTES,
	RESEARCH_STATUS_SENTINEL,
} from "@/features/backtest/research-contract";
import {
	normalizeOrigin,
	parseResearchCliArgs,
	runResearchCli,
} from "../../../../scripts/quant/sandbox-research-run";

const execdMock = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock("@cogni/sandbox", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cogni/sandbox")>();
	return {
		...actual,
		ExecdSandboxClient: class {
			runCommand = execdMock.runCommand;
		},
		SandboxRequestError: class SandboxRequestError extends Error {},
	};
});
vi.mock("@/shared/config", () => ({
	getNodeName: () => "poly",
}));

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../..",
);
const BUNDLER = path.join(
	REPO_ROOT,
	"scripts/quant/sandbox_bundle_research.mjs",
);

function buildTempNodeCache(root: string): string {
	const cache = path.join(root, "node-cache");
	mkdirSync(cache, { recursive: true });
	const req = createRequire(path.join(REPO_ROOT, "package.json"));
	const appReq = createRequire(path.join(REPO_ROOT, "app/package.json"));
	const tsxDir = path.dirname(req.resolve("tsx/package.json"));
	const zodDir = path.dirname(appReq.resolve("zod/package.json"));
	writeFileSync(
		path.join(cache, "package.json"),
		JSON.stringify({ name: "test-cache", private: true }),
	);
	mkdirSync(path.join(cache, "node_modules"), { recursive: true });
	symlinkSync(tsxDir, path.join(cache, "node_modules/tsx"));
	symlinkSync(zodDir, path.join(cache, "node_modules/zod"));
	return cache;
}

describe("sandbox_bundle_research.mjs & Node 22 --permission", () => {
	let workRoot = "";
	let nodeCache = "";

	beforeAll(() => {
		workRoot = realpathSync(
			mkdtempSync(path.join(tmpdir(), "poly-research-test-")),
		);
		nodeCache = buildTempNodeCache(workRoot);
	});

	afterAll(() => {
		if (workRoot) rmSync(workRoot, { recursive: true, force: true });
	});

	it("rejects child_process, vm, symlink escapes, and imports outside scripts/quant or app/src/features", () => {
		const repo = path.join(workRoot, "fake-repo");
		mkdirSync(path.join(repo, "scripts/quant"), { recursive: true });
		mkdirSync(path.join(repo, "app/src/adapters"), { recursive: true });
		writeFileSync(
			path.join(repo, "app/src/adapters/secret.ts"),
			"export const x = 1;\n",
		);
		const outsideFile = path.join(workRoot, "outside.ts");
		writeFileSync(outsideFile, "export const y = 2;\n");
		symlinkSync(outsideFile, path.join(repo, "scripts/quant/sym-escape.ts"));

		const outFile = path.join(workRoot, "bundle-bad.mjs");
		const cases: Array<[string, string, string]> = [
			[
				"bare-child",
				"import cp from 'child_process'; console.log(cp);",
				"child_process",
			],
			[
				"node-child",
				"import cp from 'node:child_process'; console.log(cp);",
				"child_process",
			],
			["vm", "import vm from 'node:vm'; console.log(vm);", "vm"],
			[
				"adapter-escape",
				"import { x } from '../../app/src/adapters/secret'; console.log(x);",
				"outside",
			],
			["symlink-entry", "", "symlink"],
		];

		for (const [name, src, expectText] of cases) {
			const rel =
				name === "symlink-entry"
					? "scripts/quant/sym-escape.ts"
					: `scripts/quant/${name}.ts`;
			if (name !== "symlink-entry") {
				writeFileSync(path.join(repo, rel), src);
			}
			const res = spawnSync(
				process.execPath,
				[
					BUNDLER,
					"--repo",
					repo,
					"--node-cache",
					nodeCache,
					"--entry",
					rel,
					"--out",
					outFile,
				],
				{ encoding: "utf8" },
			);
			expect(res.status, `${name} stderr=${res.stderr}`).toBe(10);
			expect(res.stderr, name).toContain(expectText);
		}
	});

	it("bundles scripts/quant importing ./polymarket-research-lib and enforces Node --permission at runtime", () => {
		const repo = path.join(workRoot, "real-import-repo");
		mkdirSync(path.join(repo, "scripts/quant"), { recursive: true });
		writeFileSync(
			path.join(repo, "scripts/quant/polymarket-research-lib.ts"),
			readFileSync(
				path.join(REPO_ROOT, "scripts/quant/polymarket-research-lib.ts"),
			),
		);
		const secretFile = path.join(workRoot, "host-secret.txt");
		writeFileSync(secretFile, "TOP_SECRET_VALUE");

		const scriptRel = "scripts/quant/__inline_research__.ts";
		writeFileSync(
			path.join(repo, scriptRel),
			`import fs from "node:fs";
import { computeTakerFee } from "./polymarket-research-lib";
const target = process.argv[2];
let denied = false;
try {
  fs.readFileSync(target, "utf8");
} catch (err: any) {
  denied = err?.code === "ERR_ACCESS_DENIED";
}
const resultFile = process.env.POLY_RESEARCH_RESULT_FILE!;
fs.writeFileSync(resultFile, JSON.stringify({ denied, fee: computeTakerFee(10, 0.5, { r: 0.05, e: 1, to: true }) }));
console.log("ok");
`,
		);

		const bundleDir = path.join(workRoot, "bundle-ok");
		const outDir = path.join(workRoot, "out-ok");
		mkdirSync(bundleDir, { recursive: true });
		mkdirSync(outDir, { recursive: true });
		const bundlePath = path.join(bundleDir, "research.mjs");
		const bRes = spawnSync(
			process.execPath,
			[
				BUNDLER,
				"--repo",
				repo,
				"--node-cache",
				nodeCache,
				"--entry",
				scriptRel,
				"--out",
				bundlePath,
			],
			{ encoding: "utf8" },
		);
		expect(bRes.status, bRes.stderr).toBe(0);

		const resultFile = path.join(outDir, "result.json");
		const runRes = spawnSync(
			process.execPath,
			[
				"--permission",
				`--allow-fs-read=${bundleDir}`,
				`--allow-fs-read=${outDir}`,
				`--allow-fs-write=${outDir}`,
				bundlePath,
				secretFile,
			],
			{
				cwd: outDir,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					POLY_RESEARCH_RESULT_FILE: resultFile,
				},
				encoding: "utf8",
			},
		);
		expect(runRes.status, runRes.stderr).toBe(0);
		expect(runRes.stdout.trim()).toBe("ok");
		const parsed = JSON.parse(readFileSync(resultFile, "utf8"));
		expect(parsed.denied).toBe(true);
		expect(parsed.fee).toBeGreaterThan(0);
	});
});

describe("sandbox-research-run CLI", () => {
	it("enforces HTTPS outside loopback and parses --arg and -- passthrough", () => {
		expect(normalizeOrigin("https://poly.cognidao.org")).toBe(
			"https://poly.cognidao.org",
		);
		expect(normalizeOrigin("http://127.0.0.1:3000")).toBe(
			"http://127.0.0.1:3000",
		);
		expect(() => normalizeOrigin("http://poly.cognidao.org")).toThrow();
		expect(() =>
			normalizeOrigin("https://user:pass@poly.cognidao.org"),
		).toThrow();

		const parsed = parseResearchCliArgs([
			"--script",
			"scripts/quant/shadow-non-sports-flb.ts",
			"--arg",
			"--cycles",
			"--",
			"1",
			"--max-markets",
			"3",
		]);
		expect(parsed.args).toEqual(["--cycles", "1", "--max-markets", "3"]);
	});

	it("supports --dry-run preflight without requiring COGNI_NODE_API_KEY", async () => {
		const lines: string[] = [];
		const errs: string[] = [];
		const res = await runResearchCli(
			[
				"--script",
				"scripts/quant/shadow-non-sports-flb.ts",
				"--dry-run",
				"--arg",
				"--cycles",
				"--arg",
				"1",
			],
			{
				env: {},
				stdout: (l) => lines.push(l),
				stderr: (l) => errs.push(l),
			},
		);
		expect(res.exitCode).toBe(0);
		expect(errs).toEqual([]);
		expect(JSON.parse(lines.join("\n"))).toMatchObject({
			ok: true,
			mode: "repo_script",
			scriptPath: "scripts/quant/shadow-non-sports-flb.ts",
		});
	});
});

describe("exported RESEARCH_*_COMMAND templates & redaction", () => {
	it("passes bash -n and Python AST parsing for every exported command template", () => {
		const templates = {
			RESEARCH_LAUNCH_COMMAND,
			RESEARCH_STATUS_COMMAND,
			RESEARCH_OUTPUT_CHUNK_COMMAND,
			RESEARCH_LIST_COMMAND,
			RESEARCH_STOP_COMMAND,
		};
		for (const [name, script] of Object.entries(templates)) {
			const res = spawnSync("bash", ["-n"], {
				input: script,
				encoding: "utf8",
			});
			expect(res.status, `${name}: ${res.stderr}`).toBe(0);

			// Parse every embedded <<'PY' ... PY heredoc with Python ast.parse.
			const matches = script.matchAll(/<<'PY'[^\n]*\n([\s\S]*?)\nPY(?:\s|$)/g);
			for (const m of matches) {
				const pySrc = m[1] ?? "";
				const pyRes = spawnSync(
					"python3",
					["-I", "-c", "import ast,sys; ast.parse(sys.stdin.read())"],
					{ input: pySrc, encoding: "utf8" },
				);
				expect(pyRes.status, `${name} python heredoc: ${pyRes.stderr}`).toBe(0);
			}
		}

		// Also validate inner `nohup setsid bash -c '...'` payload with bash -n.
		const innerMatch = RESEARCH_LAUNCH_COMMAND.match(
			/nohup setsid bash -c '([\s\S]*?)' _ /,
		);
		expect(innerMatch).not.toBeNull();
		const innerScript = (innerMatch?.[1] ?? "").replaceAll("'\\''", "'");
		const innerRes = spawnSync("bash", ["-n"], {
			input: innerScript,
			encoding: "utf8",
		});
		expect(innerRes.status, `inner bash -c: ${innerRes.stderr}`).toBe(0);
	});

	it("redacts secrets in getRunStatus args, tails, and resultJson", async () => {
		const runId = "11111111-2222-4333-8444-555555555555";
		const cap = createSandboxResearchCapability({
			SANDBOX_EXECD_TOKEN: "a".repeat(64),
			APP_BASE_URL: "https://poly-test.cognidao.org",
		} as never);
		expect(cap).not.toBeNull();
		if (!cap) return;
		execdMock.runCommand.mockResolvedValueOnce({
			exitCode: 0,
			output: `${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
				outcome: "found",
				alive: false,
				status: {
					runId,
					status: "done",
					phase: "done",
					mode: "inline_script",
					slot: 1,
					exitCode: 0,
				},
				summary: {
					args: [
						"--token",
						"COGNI_NODE_API_KEY=cogni_ag_sk_v1_secretvalue999",
						"GH_TOKEN=ghp_123456789012345678901234567890123456",
					],
				},
				resultJson: {
					ok: true,
					leak: "EXECD_ACCESS_TOKEN=supersecret123456",
				},
				stdoutTail: "DATABASE_URL=postgres://user:pass@host/db",
				stderrTail: "Bearer abcdefghijklmnopqrstuvwxyz",
				resultBytes: 64,
				stdoutBytes: 32,
				stderrBytes: 32,
			})}`,
		});
		const res = await cap.getRunStatus(runId);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.data.args).toEqual(["--token", "[REDACTED]", "[REDACTED]"]);
		expect(JSON.stringify(res.data.resultJson)).not.toContain(
			"supersecret123456",
		);
		expect(res.data.stdoutTail).toBe("[REDACTED]");
		expect(res.data.stderrTail).toBe("[REDACTED]");
	});

	it("rejects result.json > 256 KiB and symlinks in run-sandbox-research.sh validator", () => {
		const shSrc = readFileSync(
			path.join(REPO_ROOT, "scripts/quant/run-sandbox-research.sh"),
			"utf8",
		);
		const m = shSrc.match(/MAX_RESULT_BYTES" <<'PY'\n([\s\S]*?)\nPY/);
		expect(m).not.toBeNull();
		const validatorPy = m?.[1] ?? "";
		const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "poly-res-cap-")));
		try {
			const dst = path.join(tmp, "dst.json");
			const big = path.join(tmp, "big.json");
			writeFileSync(
				big,
				JSON.stringify({ data: "x".repeat(MAX_RESEARCH_RESULT_JSON_BYTES) }),
			);
			const bigRes = spawnSync(
				"python3",
				[
					"-I",
					"-c",
					validatorPy,
					big,
					dst,
					String(MAX_RESEARCH_RESULT_JSON_BYTES),
				],
				{ encoding: "utf8" },
			);
			expect(bigRes.status).not.toBe(0);

			const target = path.join(tmp, "target.json");
			const sym = path.join(tmp, "sym.json");
			writeFileSync(target, '{"ok":true}');
			symlinkSync(target, sym);
			const symRes = spawnSync(
				"python3",
				[
					"-I",
					"-c",
					validatorPy,
					sym,
					dst,
					String(MAX_RESEARCH_RESULT_JSON_BYTES),
				],
				{ encoding: "utf8" },
			);
			expect(symRes.status).not.toBe(0);

			const okRes = spawnSync(
				"python3",
				[
					"-I",
					"-c",
					validatorPy,
					target,
					dst,
					String(MAX_RESEARCH_RESULT_JSON_BYTES),
				],
				{ encoding: "utf8" },
			);
			expect(okRes.status).toBe(0);
			expect(JSON.parse(readFileSync(dst, "utf8"))).toEqual({ ok: true });
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
