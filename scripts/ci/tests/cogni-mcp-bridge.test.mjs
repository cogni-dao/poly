// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
//
// Hermetic tests for scripts/agent/cogni-mcp-bridge.mjs. Run with:
//   node --test scripts/ci/tests/cogni-mcp-bridge.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const BRIDGE_SCRIPT = path.join(
	REPO_ROOT,
	"scripts/agent/cogni-mcp-bridge.mjs",
);

function mkTempDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRepoFixture(dir, slug = "demo") {
	fs.mkdirSync(path.join(dir, ".cogni"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, ".cogni/repo-spec.yaml"),
		`schema_version: "0.1.4"\nintent:\n  name: ${slug}\n`,
	);
}

function cleanEnv(overrides = {}) {
	const env = { ...process.env };
	for (const k of [
		"CONDUCTOR_WORKSPACE_PATH",
		"CONDUCTOR_ROOT_PATH",
		"COGNI_MCP_TARGET",
		"COGNI_MCP_URL",
		"COGNI_NODE_API_KEY",
		"COGNI_CANDIDATE_NODE_API_KEY",
		"COGNI_NODE_API_KEY_LOCAL",
		"PORT",
	]) {
		delete env[k];
	}
	return { ...env, ...overrides };
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function runBridgeWarm({ cwd, env }) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BRIDGE_SCRIPT, "--warm"], {
			cwd,
			env: cleanEnv(env),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function sendRpcLines(lines, { cwd, env }) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
			cwd,
			env: cleanEnv(env),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const startedAt = Date.now();
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => {
			const messages = stdout
				.split(/\r?\n/)
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			resolve({ code, messages, stderr, elapsedMs: Date.now() - startedAt });
		});
		for (const msg of lines) {
			child.stdin.write(`${JSON.stringify(msg)}\n`);
		}
		child.stdin.end();
	});
}

async function startMockMcpServer(handler, host = "127.0.0.1") {
	const requests = [];
	const server = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk.toString("utf8");
		const parsed = body ? JSON.parse(body) : null;
		requests.push({ auth: req.headers.authorization || "", body: parsed });
		await handler(parsed, req, res);
	});
	await new Promise((resolve) => server.listen(0, host, resolve));
	const { port } = server.address();
	const formattedHost = host.includes(":") ? `[${host}]` : host;
	return {
		url: `http://${formattedHost}:${port}/api/v1/mcp`,
		port,
		requests,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

test("inert mode outside Cogni repo returns 0 tools with no network", async () => {
	const tmp = mkTempDir("cogni-mcp-inert-");
	const cogniHome = mkTempDir("cogni-home-inert-");
	try {
		const { code, messages } = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
				{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
				{ jsonrpc: "2.0", id: 3, method: "ping", params: {} },
				{
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{
				cwd: tmp,
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_URL: "http://127.0.0.1:1/unreachable",
				},
			},
		);
		assert.equal(code, 0);
		assert.equal(
			messages.find((m) => m.id === 1).result.serverInfo.name,
			"cogni-node-inactive",
		);
		assert.deepEqual(messages.find((m) => m.id === 2).result.tools, []);
		assert.deepEqual(messages.find((m) => m.id === 3).result, {});
		assert.equal(messages.find((m) => m.id === 4).error.code, -32601);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("rejects malicious slug, invalid PORT, embedded credentials, and non-HTTPS remote URLs", async () => {
	const tmp = mkTempDir("cogni-mcp-sec-");
	const cogniHome = mkTempDir("cogni-home-sec-");
	try {
		writeRepoFixture(tmp, "evil.example/#");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=secret-1\n",
			{ mode: 0o600 },
		);
		const badSlug = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome } },
		);
		assert.deepEqual(badSlug.messages[0].result.tools, []);
		assert.match(badSlug.stderr, /refusing invalid or unsafe/);

		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY_LOCAL=secret-2\n",
			{ mode: 0o600 },
		);
		const badPort = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
			{
				cwd: tmp,
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_TARGET: "local",
					PORT: "3200@evil",
				},
			},
		);
		assert.deepEqual(badPort.messages[0].result.tools, []);
		assert.match(badPort.stderr, /refusing invalid or unsafe/);

		for (const url of [
			"https://user:pass@example.com/api/v1/mcp",
			"http://example.com/api/v1/mcp",
		]) {
			const res = await sendRpcLines(
				[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
				{
					cwd: tmp,
					env: {
						COGNI_HOME: cogniHome,
						COGNI_MCP_URL: url,
						COGNI_NODE_API_KEY: "k",
					},
				},
			);
			assert.deepEqual(res.messages[0].result.tools, []);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("live proxy forwards Bearer auth, supports SSE, SWR stale refresh, caches non-secret metadata, and invalidates on -32601", async () => {
	const tmp = mkTempDir("cogni-mcp-live-");
	const cogniHome = mkTempDir("cogni-home-live-");
	const secretKey = "test-secret-key-do-not-cache-9911";
	let returnMethodNotFound = false;
	let serverVersion = "1.0.0";
	let useSse = false;

	const mock = await startMockMcpServer((msg, req, res) => {
		if (req.headers.authorization !== `Bearer ${secretKey}`) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (msg.method === "initialize") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: serverVersion },
					},
				}),
			);
		} else if (msg.method === "tools/list") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		} else if (msg.method === "tools/call") {
			const payload = returnMethodNotFound
				? {
						jsonrpc: "2.0",
						id: msg.id,
						error: { code: -32601, message: "Tool not found" },
					}
				: {
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: "ok-live" }] },
					};
			if (useSse) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					`event: message\ndata: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,
				);
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(payload));
			}
		}
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			`COGNI_NODE_API_KEY=${secretKey}\n`,
			{ mode: 0o600 },
		);

		const warmRes = await runBridgeWarm({
			cwd: tmp,
			env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url },
		});
		assert.equal(warmRes.code, 0, warmRes.stdout + warmRes.stderr);
		assert.match(warmRes.stdout, /warm ok:.*tools=1/);

		const cacheDir = path.join(cogniHome, "cache");
		const cacheFiles = fs.readdirSync(cacheDir);
		assert.equal(cacheFiles.length, 1);
		const cacheFile = path.join(cacheDir, cacheFiles[0]);
		assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
		assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
		assert.equal(fs.readFileSync(cacheFile, "utf8").includes(secretKey), false);

		useSse = true;
		const countBefore = mock.requests.length;
		const hit = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
				{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
				{
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(hit.code, 0);
		assert.equal(
			hit.messages.find((m) => m.id === 1).result.serverInfo.name,
			"mock-hub",
		);
		assert.equal(hit.messages.find((m) => m.id === 2).result.tools.length, 1);
		assert.equal(
			hit.messages.find((m) => m.id === 3).result.content[0].text,
			"ok-live",
		);
		assert.equal(mock.requests.length - countBefore, 1);
		assert.equal(mock.requests.at(-1).body.method, "tools/call");

		const stale = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		stale.cachedAt = Date.now() - 10 * 60 * 1000;
		fs.writeFileSync(cacheFile, JSON.stringify(stale), { mode: 0o600 });
		serverVersion = "2.0.0";
		const swr = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 5,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(swr.messages[0].result.serverInfo.version, "1.0.0");
		const refreshed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		assert.equal(refreshed.initializeResult.serverInfo.version, "2.0.0");

		useSse = false;
		returnMethodNotFound = true;
		const inv = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 9,
					method: "tools/call",
					params: { name: "removed_tool" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(inv.messages[0].error.code, -32601);
		assert.equal(fs.existsSync(cacheFile), false);

		const bad = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 10,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{
				cwd: tmp,
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_URL: mock.url,
					COGNI_NODE_API_KEY: "wrong-secret-xyz",
				},
			},
		);
		assert.equal(bad.messages[0].error.code, -32000);
		assert.match(bad.messages[0].error.message, /HTTP 401/);
		assert.equal(
			bad.messages[0].error.message.includes("wrong-secret-xyz"),
			false,
		);
	} finally {
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("eliminates HOL blocking and runs parallel tools/call within MAX_INFLIGHT=6 without truncation on close", async () => {
	const tmp = mkTempDir("cogni-mcp-par-");
	const cogniHome = mkTempDir("cogni-home-par-");
	let active = 0;
	let maxActive = 0;

	const mock = await startMockMcpServer(async (msg, _req, res) => {
		active += 1;
		if (active > maxActive) maxActive = active;
		try {
			const delayMs = msg.params?.arguments?.delayMs ?? 120;
			await delay(delayMs);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									id: msg.id,
									pad: "p".repeat(1024),
								}),
							},
						],
					},
				}),
			);
		} finally {
			active -= 1;
		}
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=par-key-1\n",
			{ mode: 0o600 },
		);

		// Fast call behind slow call must complete first (no HOL blocking)
		const hol = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: "slow",
					method: "tools/call",
					params: { name: "t", arguments: { delayMs: 320 } },
				},
				{
					jsonrpc: "2.0",
					id: "fast",
					method: "tools/call",
					params: { name: "t", arguments: { delayMs: 15 } },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(hol.code, 0);
		assert.deepEqual(
			hol.messages.map((m) => m.id),
			["fast", "slow"],
		);

		// 4 x 150ms parallel calls finish well under serial 600ms
		const speed = await sendRpcLines(
			Array.from({ length: 4 }, (_, i) => ({
				jsonrpc: "2.0",
				id: `p-${i}`,
				method: "tools/call",
				params: { name: "t", arguments: { delayMs: 150 } },
			})),
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(speed.code, 0);
		assert.equal(speed.messages.length, 4);
		assert.ok(
			speed.elapsedMs < 480,
			`expected parallel speedup (<480ms), got ${speed.elapsedMs}ms`,
		);

		// 10 simultaneous calls honor MAX_INFLIGHT=6 and drain all buffered JSONL cleanly
		active = 0;
		maxActive = 0;
		const cap = await sendRpcLines(
			Array.from({ length: 10 }, (_, i) => ({
				jsonrpc: "2.0",
				id: i + 1,
				method: "tools/call",
				params: { name: "t", arguments: { delayMs: 120 } },
			})),
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(cap.code, 0);
		assert.equal(cap.messages.length, 10);
		assert.ok(maxActive >= 2, `expected concurrency >= 2, got ${maxActive}`);
		assert.ok(maxActive <= 6, `expected MAX_INFLIGHT <= 6, got ${maxActive}`);
		const ids = cap.messages.map((m) => m.id).sort((a, b) => a - b);
		assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	} finally {
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("cacheEpoch prevents stale initialize from repopulating cache after concurrent -32601 invalidation, and concurrent metadata writes preserve both fields", async () => {
	const tmp = mkTempDir("cogni-mcp-epoch-");
	const cogniHome = mkTempDir("cogni-home-epoch-");
	const mock = await startMockMcpServer(async (msg, _req, res) => {
		if (msg.method === "initialize") {
			await delay(msg.params?.delayMs ?? 0);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: "1.0.0" },
					},
				}),
			);
		} else if (msg.method === "tools/list") {
			await delay(msg.params?.delayMs ?? 0);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		} else if (msg.method === "tools/call" && msg.params?.name === "missing") {
			await delay(30);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32601, message: "Tool not found" },
				}),
			);
		} else {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
		}
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=epoch-secret-999\n",
			{ mode: 0o600 },
		);

		// Concurrent initialize + tools/list preserve both fields
		const both = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25", delayMs: 60 },
				},
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/list",
					params: { delayMs: 80 },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(both.code, 0);
		const cacheDir = path.join(cogniHome, "cache");
		const cacheFiles = fs.readdirSync(cacheDir);
		assert.equal(cacheFiles.length, 1);
		const cacheFile = path.join(cacheDir, cacheFiles[0]);
		const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		assert.equal(cached.initializeResult.serverInfo.name, "mock-hub");
		assert.equal(cached.toolsListResult.tools[0].name, "node_whoami");

		// Fresh cache dir: slow initialize starts before fast -32601 invalidation.
		fs.rmSync(cacheDir, { recursive: true, force: true });
		const race = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25", delayMs: 220 },
				},
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "missing" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(race.code, 0);
		assert.equal(race.messages.find((m) => m.id === 2).error.code, -32601);
		assert.equal(fs.existsSync(cacheFile), false);
	} finally {
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("HTTP error isolates failing call without leaking secret or blocking sibling responses", async () => {
	const tmp = mkTempDir("cogni-mcp-err-");
	const cogniHome = mkTempDir("cogni-home-err-");
	const secret = "super-secret-bearer-token-777";
	const mock = await startMockMcpServer(async (msg, _req, res) => {
		if (msg.params?.name === "fail") {
			await delay(20);
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		await delay(80);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: "sibling-ok" }] },
			}),
		);
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			`COGNI_NODE_API_KEY=${secret}\n`,
			{ mode: 0o600 },
		);
		const res = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: "err",
					method: "tools/call",
					params: { name: "fail" },
				},
				{
					jsonrpc: "2.0",
					id: "ok",
					method: "tools/call",
					params: { name: "ok" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(res.code, 0);
		const errMsg = res.messages.find((m) => m.id === "err");
		const okMsg = res.messages.find((m) => m.id === "ok");
		assert.equal(errMsg.error.code, -32000);
		assert.match(errMsg.error.message, /HTTP 401/);
		assert.equal(errMsg.error.message.includes(secret), false);
		assert.equal(okMsg.result.content[0].text, "sibling-ok");
	} finally {
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("IPv6 loopback [::1] URL is allowed and CONDUCTOR_WORKSPACE_PATH resolves git-common-dir .env.cogni when cwd=/", async () => {
	const mainRepo = mkTempDir("cogni-mcp-main-");
	const wtDir = path.join(mkTempDir("cogni-mcp-wt-"), "wt");
	const cogniHome = mkTempDir("cogni-home-wt-");
	const secretKey = "wt-common-key-4422";

	let mock;
	try {
		mock = await startMockMcpServer((msg, req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secretKey}`);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		}, "::1");
	} catch {
		mock = await startMockMcpServer((msg, req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secretKey}`);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		}, "127.0.0.1");
	}

	try {
		execFileSync("git", ["init", "-q", mainRepo]);
		execFileSync("git", ["-C", mainRepo, "config", "user.email", "t@e.com"]);
		execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
		writeRepoFixture(mainRepo, "demo");
		execFileSync("git", ["-C", mainRepo, "add", "."]);
		execFileSync("git", ["-C", mainRepo, "commit", "-q", "-m", "init"]);
		fs.writeFileSync(
			path.join(mainRepo, ".env.cogni"),
			`COGNI_NODE_API_KEY=${secretKey}\n`,
			{ mode: 0o600 },
		);
		execFileSync("git", [
			"-C",
			mainRepo,
			"worktree",
			"add",
			"-q",
			"-b",
			"wt",
			wtDir,
		]);

		const res = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
			{
				cwd: "/",
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_URL: mock.url,
					CONDUCTOR_WORKSPACE_PATH: wtDir,
				},
			},
		);
		assert.equal(res.code, 0);
		assert.equal(res.messages[0].result.tools[0].name, "node_whoami");
	} finally {
		await mock.close();
		try {
			execFileSync("git", [
				"-C",
				mainRepo,
				"worktree",
				"remove",
				"--force",
				wtDir,
			]);
		} catch {}
		fs.rmSync(mainRepo, { recursive: true, force: true });
		fs.rmSync(path.dirname(wtDir), { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});
