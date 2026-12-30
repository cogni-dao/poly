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
import { createHash, randomBytes } from "node:crypto";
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
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createSandboxResearchCapability,
	RESEARCH_LAUNCH_COMMAND,
	RESEARCH_LIST_COMMAND,
	RESEARCH_OUTPUT_CHUNK_COMMAND,
	RESEARCH_RESULT_CHUNK_COMMAND,
	RESEARCH_STATUS_COMMAND,
	RESEARCH_STOP_COMMAND,
} from "@/bootstrap/capabilities/sandbox-research";
import {
	MAX_RESEARCH_RESULT_GZIP_BYTES,
	MAX_RESEARCH_RESULT_JSON_BYTES,
	RESEARCH_RESULT_SENTINEL,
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
		mkdirSync(path.join(repo, "scripts/quant/lib"), { recursive: true });
		for (const libFile of [
			"index.ts",
			"polymarket-data.ts",
			"sim-fills.ts",
			"stats.ts",
		]) {
			writeFileSync(
				path.join(repo, "scripts/quant/lib", libFile),
				readFileSync(path.join(REPO_ROOT, "scripts/quant/lib", libFile)),
			);
		}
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
			RESEARCH_RESULT_CHUNK_COMMAND,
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
			// Atomic write leaves no stray temp files alongside dst.
			const lsRes = spawnSync("ls", ["-A", tmp], { encoding: "utf8" });
			expect(lsRes.stdout).not.toContain(".tmp.");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("keeps status/chunk/list frames <= 28k ASCII chars and round-trips inline_gzip, chunked_gzip, null, oversize, and refusals", async () => {
		const extractPy = (tpl: string, sentinel: string, runsDir: string) => {
			const m = tpl.match(/<<'PY'[^\n]*\n([\s\S]*?)\nPY(?:\s|$)/);
			expect(m).not.toBeNull();
			return {
				py: (m?.[1] ?? "").replaceAll("/workspace/.research/runs", runsDir),
				sentinel,
			};
		};
		const runPy = (py: string, sentinel: string, args: string[]) => {
			const res = spawnSync("python3", ["-I", "-c", py, ...args], {
				encoding: "utf8",
				maxBuffer: 4 * 1024 * 1024,
			});
			expect(res.status, res.stderr).toBe(0);
			return `${sentinel}${res.stdout.trim()}`;
		};

		const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "poly-res-32k-")));
		try {
			const runsDir = path.join(tmp, "runs");
			mkdirSync(runsDir, { recursive: true });
			const statusPy = extractPy(
				RESEARCH_STATUS_COMMAND,
				RESEARCH_STATUS_SENTINEL,
				runsDir,
			);
			const chunkPy = extractPy(
				RESEARCH_RESULT_CHUNK_COMMAND,
				RESEARCH_RESULT_SENTINEL,
				runsDir,
			);

			const cap = createSandboxResearchCapability({
				SANDBOX_EXECD_TOKEN: "a".repeat(64),
				APP_BASE_URL: "https://poly-test.cognidao.org",
			} as never);
			expect(cap).not.toBeNull();
			if (!cap) return;

			const makeRunDir = (
				runId: string,
				opts: {
					resultRaw?: Buffer;
					status?: Record<string, unknown>;
					summary?: Record<string, unknown>;
					stdout?: string;
					stderr?: string;
				},
			) => {
				const dir = path.join(runsDir, runId);
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					path.join(dir, "status.json"),
					JSON.stringify(
						opts.status ?? {
							runId,
							status: "done",
							phase: "done",
							mode: "inline_script",
							slot: 1,
							exitCode: 0,
							startedAt: "2026-12-30T00:00:00Z",
						},
					),
				);
				if (opts.summary) {
					writeFileSync(
						path.join(dir, "summary.json"),
						JSON.stringify(opts.summary),
					);
				}
				if (opts.resultRaw !== undefined) {
					writeFileSync(path.join(dir, "result.json"), opts.resultRaw);
				}
				if (opts.stdout !== undefined) {
					writeFileSync(path.join(dir, "script.stdout.log"), opts.stdout);
				}
				if (opts.stderr !== undefined) {
					writeFileSync(path.join(dir, "script.stderr.log"), opts.stderr);
				}
			};

			// 1. 45 KiB compressible result.json -> inline_gzip <= 28k chars + secret scrubbed.
			const runInline = "10000000-0000-4000-8000-000000000001";
			const inlineObj = {
				ok: true,
				leak: "EXECD_ACCESS_TOKEN=supersecretinline123",
				rows: Array.from({ length: 900 }, (_, i) => ({
					i,
					tag: "same-event-spread-audit-ok",
					val: i * 0.5,
				})),
			};
			const inlineRaw = Buffer.from(JSON.stringify(inlineObj), "utf8");
			expect(inlineRaw.length).toBeGreaterThan(45_000);
			makeRunDir(runInline, { resultRaw: inlineRaw });
			const inlineFrame = runPy(statusPy.py, statusPy.sentinel, [runInline]);
			expect(inlineFrame.length).toBeLessThanOrEqual(28_000);
			expect(inlineFrame).toContain('"resultEncoding":"inline_gzip"');
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: inlineFrame,
			});
			const inlineRes = await cap.getRunStatus(runInline);
			expect(inlineRes.ok).toBe(true);
			if (!inlineRes.ok) return;
			expect(inlineRes.data.resultTruncated).toBe(false);
			expect(inlineRes.data.resultBytes).toBe(inlineRaw.length);
			expect(JSON.stringify(inlineRes.data.resultJson)).not.toContain(
				"supersecretinline123",
			);
			expect((inlineRes.data.resultJson as typeof inlineObj).rows).toHaveLength(
				900,
			);

			// 2. ~160 KiB incompressible high-entropy JSON -> chunked_gzip, every frame <= 28k.
			const runChunk = "10000000-0000-4000-8000-000000000002";
			const highEntropy = randomBytes(120_000).toString("base64");
			const chunkObj = { ok: true, blob: highEntropy };
			const chunkRaw = Buffer.from(JSON.stringify(chunkObj), "utf8");
			expect(chunkRaw.length).toBeGreaterThan(155_000);
			makeRunDir(runChunk, { resultRaw: chunkRaw });
			const chunkStatusFrame = runPy(statusPy.py, statusPy.sentinel, [
				runChunk,
			]);
			expect(chunkStatusFrame.length).toBeLessThanOrEqual(28_000);
			expect(chunkStatusFrame).toContain('"resultEncoding":"chunked_gzip"');
			execdMock.runCommand.mockImplementation(
				async (req: { command: string; envs?: Record<string, string> }) => {
					if (req.command === RESEARCH_STATUS_COMMAND) {
						return { exitCode: 0, output: chunkStatusFrame };
					}
					const out = runPy(chunkPy.py, chunkPy.sentinel, [
						req.envs?.RS_RUN_ID ?? "",
						req.envs?.RS_OFFSET ?? "0",
						req.envs?.RS_LENGTH ?? "1",
					]);
					expect(out.length).toBeLessThanOrEqual(28_000);
					return { exitCode: 0, output: out };
				},
			);
			const chunkRes = await cap.getRunStatus(runChunk);
			expect(chunkRes.ok).toBe(true);
			if (!chunkRes.ok) return;
			expect(chunkRes.data.resultTruncated).toBe(false);
			expect(chunkRes.data.resultBytes).toBe(chunkRaw.length);
			expect(chunkRes.data.resultJson).toEqual(chunkObj);

			// Verify gzip framing cap accepts incompressible 262,144 B random payload (262,242 B gzip).
			const exactIncompGz = gzipSync(
				randomBytes(MAX_RESEARCH_RESULT_JSON_BYTES),
				{
					level: 6,
				},
			);
			expect(exactIncompGz.length).toBeGreaterThan(
				MAX_RESEARCH_RESULT_JSON_BYTES,
			);
			expect(exactIncompGz.length).toBeLessThanOrEqual(
				MAX_RESEARCH_RESULT_GZIP_BYTES,
			);

			// 3. Literal JSON `null` (4 bytes) -> inline_gzip, resultTruncated=false, resultBytes=4.
			const runNull = "10000000-0000-4000-8000-000000000003";
			makeRunDir(runNull, { resultRaw: Buffer.from("null", "utf8") });
			const nullFrame = runPy(statusPy.py, statusPy.sentinel, [runNull]);
			expect(nullFrame).toContain('"resultEncoding":"inline_gzip"');
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: nullFrame,
			});
			const nullRes = await cap.getRunStatus(runNull);
			expect(nullRes.ok).toBe(true);
			if (!nullRes.ok) return;
			expect(nullRes.data.resultJson).toBeNull();
			expect(nullRes.data.resultBytes).toBe(4);
			expect(nullRes.data.resultTruncated).toBe(false);

			// 4. Oversize > 256 KiB (both on-disk and runner-skipped metadata) -> HTTP 200 resultTruncated=true.
			const runOver = "10000000-0000-4000-8000-000000000004";
			const overRaw = Buffer.alloc(MAX_RESEARCH_RESULT_JSON_BYTES + 10, 0x61);
			makeRunDir(runOver, { resultRaw: overRaw });
			const overFrame = runPy(statusPy.py, statusPy.sentinel, [runOver]);
			expect(overFrame.length).toBeLessThanOrEqual(28_000);
			expect(overFrame).toContain('"resultEncoding":"oversize"');
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: overFrame,
			});
			const overRes = await cap.getRunStatus(runOver);
			expect(overRes.ok).toBe(true);
			if (!overRes.ok) return;
			expect(overRes.data.resultJson).toBeNull();
			expect(overRes.data.resultTruncated).toBe(true);
			expect(overRes.data.resultBytes).toBe(overRaw.length);
			expect(overRes.data.message).toContain(
				String(MAX_RESEARCH_RESULT_JSON_BYTES),
			);

			const runSkipped = "10000000-0000-4000-8000-000000000005";
			makeRunDir(runSkipped, {
				status: {
					runId: runSkipped,
					status: "done",
					phase: "done",
					mode: "inline_script",
					slot: 1,
					exitCode: 0,
					resultBytes: 280_000,
					resultTruncated: true,
					message: "result.json ignored (exceeds 262144 bytes)",
				},
			});
			const skippedFrame = runPy(statusPy.py, statusPy.sentinel, [runSkipped]);
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: skippedFrame,
			});
			const skippedRes = await cap.getRunStatus(runSkipped);
			expect(skippedRes.ok).toBe(true);
			if (!skippedRes.ok) return;
			expect(skippedRes.data.resultJson).toBeNull();
			expect(skippedRes.data.resultTruncated).toBe(true);
			expect(skippedRes.data.resultBytes).toBe(280_000);

			// 5. Adversarial escaped tails + 32x256 non-ASCII Unicode args -> frame <= 28k ASCII chars.
			const runAdv = "10000000-0000-4000-8000-000000000006";
			makeRunDir(runAdv, {
				summary: {
					runId: runAdv,
					status: "done",
					mode: "inline_script",
					args: Array.from({ length: 32 }, () => "\u00e9\u4e2d".repeat(128)),
					label: "\u00e9".repeat(128),
					message: "m".repeat(500),
				},
				stdout: '"\n\\'.repeat(2000),
				stderr: '"\r\\'.repeat(2000),
			});
			const advFrame = runPy(statusPy.py, statusPy.sentinel, [runAdv]);
			expect(advFrame.length).toBeLessThanOrEqual(28_000);
			// Ensure strictly ASCII (Python len == JS UTF-16 length).
			expect([...advFrame].every((ch) => ch.charCodeAt(0) <= 0x7f)).toBe(true);

			// 6. RESEARCH_LIST_COMMAND with 50 long runs -> <= 27,000 ASCII chars, newest-first.
			const listRunsDir = path.join(tmp, "list-runs");
			mkdirSync(listRunsDir, { recursive: true });
			const list50Py = extractPy(
				RESEARCH_LIST_COMMAND,
				"__POLY_RESEARCH_LIST__",
				listRunsDir,
			);
			for (let i = 0; i < 50; i += 1) {
				const hex = i.toString(16).padStart(12, "0");
				const id = `20000000-0000-4000-8000-${hex}`;
				const d = path.join(listRunsDir, id);
				mkdirSync(d, { recursive: true });
				writeFileSync(
					path.join(d, "status.json"),
					JSON.stringify({
						runId: id,
						status: "done",
						phase: "done",
						mode: "repo_script",
						scriptPath: `scripts/quant/${"a".repeat(200)}-${i}.ts`,
						scriptSha256: "b".repeat(64),
						commitSha: "c".repeat(40),
						label: `lbl-${"d".repeat(120)}`,
						slot: 1,
						startedAt: `2026-12-30T00:${String(Math.floor(i / 2)).padStart(2, "0")}:${String((i % 2) * 30).padStart(2, "0")}Z`,
						updatedAt: "2026-12-30T00:59:00Z",
						durationSeconds: i,
						exitCode: 0,
					}),
				);
			}
			const listFrame = runPy(list50Py.py, list50Py.sentinel, ["50"]);
			expect(listFrame.length).toBeLessThanOrEqual(27_000);
			const listJson = JSON.parse(
				listFrame.slice("__POLY_RESEARCH_LIST__".length),
			);
			expect(listJson.outcome).toBe("ok");
			expect(listJson.runs.length).toBeGreaterThan(0);
			expect(listJson.runs.length).toBeLessThanOrEqual(50);
			expect(listJson.runs[0].durationSeconds).toBe(49);

			// 7. Mid-transfer refusals: pruned -> 404, checksum mismatch -> 503, corrupt inline gzip -> 200 truncated, transport -> 503.
			const fakeGz = gzipSync(Buffer.from('{"ok":true}', "utf8"), { level: 6 });
			const fakeSha = createHash("sha256").update(fakeGz).digest("hex");
			const badSha = "0".repeat(64);
			const makeChunkedStatus = (sha: string) =>
				`${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: {
						runId: runChunk,
						status: "done",
						phase: "done",
						exitCode: 0,
					},
					summary: null,
					resultEncoding: "chunked_gzip",
					resultGzipB64: null,
					resultGzipBytes: fakeGz.length,
					resultGzipSha256: sha,
					resultBytes: 11,
				})}`;

			// 7a. pruned -> 404 result_pruned
			execdMock.runCommand.mockReset();
			execdMock.runCommand
				.mockResolvedValueOnce({
					exitCode: 0,
					output: makeChunkedStatus(fakeSha),
				})
				.mockResolvedValueOnce({
					exitCode: 0,
					output: `${RESEARCH_RESULT_SENTINEL}${JSON.stringify({ outcome: "not_found" })}`,
				});
			const prunedRes = await cap.getRunStatus(runChunk);
			expect(prunedRes).toMatchObject({
				ok: false,
				status: 404,
				error: "result_pruned",
			});

			// 7b. persistent checksum mismatch (both passes = 1 status + 2 chunk reads) -> 503 result_checksum_mismatch
			execdMock.runCommand.mockReset();
			execdMock.runCommand
				.mockResolvedValueOnce({
					exitCode: 0,
					output: makeChunkedStatus(badSha),
				})
				.mockResolvedValue({
					exitCode: 0,
					output: `${RESEARCH_RESULT_SENTINEL}${JSON.stringify({
						outcome: "ok",
						totalBytes: fakeGz.length,
						offset: 0,
						b64: fakeGz.toString("base64"),
					})}`,
				});
			const mismatchRes = await cap.getRunStatus(runChunk);
			expect(mismatchRes).toMatchObject({
				ok: false,
				status: 503,
				error: "result_checksum_mismatch",
			});
			expect(execdMock.runCommand).toHaveBeenCalledTimes(3);

			// 7c. corrupt inline gzip -> 200 with resultTruncated=true
			const badGz = Buffer.from("not-a-gzip-stream", "utf8");
			const badGzSha = createHash("sha256").update(badGz).digest("hex");
			execdMock.runCommand.mockReset();
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: `${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: {
						runId: runInline,
						status: "done",
						phase: "done",
						exitCode: 0,
					},
					summary: null,
					resultEncoding: "inline_gzip",
					resultGzipB64: badGz.toString("base64"),
					resultGzipBytes: badGz.length,
					resultGzipSha256: badGzSha,
					resultBytes: badGz.length,
				})}`,
			});
			const corruptRes = await cap.getRunStatus(runInline);
			expect(corruptRes.ok).toBe(true);
			if (!corruptRes.ok) return;
			expect(corruptRes.data.resultJson).toBeNull();
			expect(corruptRes.data.resultTruncated).toBe(true);
			expect(corruptRes.data.message).toContain("invalid gzip");

			// 7d. invalid UTF-8 inside valid gzip + failed exit still appends truncation reason
			const badUtf8Gz = gzipSync(Buffer.from([0xff, 0xfe]), { level: 6 });
			const badUtf8Sha = createHash("sha256").update(badUtf8Gz).digest("hex");
			execdMock.runCommand.mockReset();
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: `${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: {
						runId: runInline,
						status: "failed",
						phase: "failed",
						exitCode: 1,
						resultBytes: 280_000,
						resultTruncated: true,
						message: "research script exited with code 1",
					},
					summary: null,
					resultEncoding: "none",
					resultBytes: 0,
				})}`,
			});
			const failedTruncRes = await cap.getRunStatus(runInline);
			expect(failedTruncRes.ok).toBe(true);
			if (!failedTruncRes.ok) return;
			expect(failedTruncRes.data.resultTruncated).toBe(true);
			expect(failedTruncRes.data.message).toContain("exceeds 262144-byte cap");

			execdMock.runCommand.mockReset();
			execdMock.runCommand.mockResolvedValueOnce({
				exitCode: 0,
				output: `${RESEARCH_STATUS_SENTINEL}${JSON.stringify({
					outcome: "found",
					alive: false,
					status: {
						runId: runInline,
						status: "done",
						phase: "done",
						exitCode: 0,
					},
					summary: null,
					resultEncoding: "inline_gzip",
					resultGzipB64: badUtf8Gz.toString("base64"),
					resultGzipBytes: badUtf8Gz.length,
					resultGzipSha256: badUtf8Sha,
					resultBytes: 2,
				})}`,
			});
			const badUtf8Res = await cap.getRunStatus(runInline);
			expect(badUtf8Res.ok).toBe(true);
			if (!badUtf8Res.ok) return;
			expect(badUtf8Res.data.resultTruncated).toBe(true);
			expect(badUtf8Res.data.message).toContain("invalid UTF-8");

			// 7e. transient chunk timeout -> 503 sandbox_request_failed
			execdMock.runCommand.mockReset();
			execdMock.runCommand
				.mockResolvedValueOnce({
					exitCode: 0,
					output: makeChunkedStatus(fakeSha),
				})
				.mockRejectedValue(new Error("timeout"));
			const xportRes = await cap.getRunStatus(runChunk);
			expect(xportRes).toMatchObject({
				ok: false,
				status: 503,
				error: "sandbox_request_failed",
			});
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("formats non-JSON HTTP 502 error bodies cleanly in sandbox-research-run CLI", async () => {
		const errs: string[] = [];
		const res = await runResearchCli(
			["--status", "0075fa2f-83af-4c74-900f-dafe00b8de4d"],
			{
				env: { COGNI_NODE_API_KEY: "cogni_ag_sk_v1_test" },
				fetchImpl: async () =>
					new Response("error code: 502", {
						status: 502,
						headers: { "content-type": "text/plain" },
					}),
				stderr: (l) => errs.push(l),
			},
		);
		expect(res.exitCode).toBe(1);
		expect(errs.join("\n")).toContain("HTTP 502 (http_502)");
		expect(errs.join("\n")).not.toContain("SyntaxError");
	});
});
