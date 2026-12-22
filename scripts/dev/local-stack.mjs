#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Poly wrapper around `cogni-local-dev stack|down` (bug.5255). Before the stack starts it:
//   A. re-aligns the app_/service_/migration_ role passwords in an existing Postgres volume
//      to the DATABASE_* URLs in .env.local (initdb.d only applies them at first init);
//   B. builds and runs the paper-trader sidecar when PAPER_SIDECAR_URL is a loopback URL;
//   C. forces `--build` when a workspace package's dist is older than its src.
// It never prints a password or a password verifier. Remove A and C once
// @cogni-dao/local-dev does them itself.
// Links: https://poly.cognidao.org/work/items/bug.5255

import { spawnSync } from "node:child_process";
import {
	createHash,
	createHmac,
	pbkdf2Sync,
	timingSafeEqual,
} from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const SIDECAR_IMAGE = "poly-paper-trader:local";
export const SIDECAR_CONTAINER = "poly-paper-sidecar";
const SIDECAR_TREE_LABEL = "com.cogni.paper-trader.tree";
const SIDECAR_CONTAINER_PORT = 9100;
const POSTGRES_IMAGE = "mirror.gcr.io/library/postgres:15-alpine";

// ---------- pure helpers (tested in local-stack.test.mjs) ----------

/** True when `stored` (a pg_authid.rolpassword) is a SCRAM-SHA-256 verifier for `password`. */
export function scramMatches(stored, password) {
	const match = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(
		stored ?? "",
	);
	if (!match) return false;
	const [, iterations, salt, storedKey] = match;
	const salted = pbkdf2Sync(
		password.normalize("NFKC"),
		Buffer.from(salt, "base64"),
		Number(iterations),
		32,
		"sha256",
	);
	const clientKey = createHmac("sha256", salted).update("Client Key").digest();
	const expected = createHash("sha256").update(clientKey).digest();
	const actual = Buffer.from(storedKey, "base64");
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Roles to align, from the three DATABASE_* URLs. */
export function roleTargets(env) {
	const targets = [];
	for (const key of [
		"DATABASE_URL",
		"DATABASE_SERVICE_URL",
		"DATABASE_MIGRATION_URL",
	]) {
		if (!env[key]) throw new Error(`.env.local is missing ${key}`);
		const url = new URL(env[key]);
		const role = decodeURIComponent(url.username);
		if (!/^[a-z_][a-z0-9_]*$/.test(role))
			throw new Error(`${key} has an unexpected role name`);
		targets.push({ key, role, password: decodeURIComponent(url.password) });
	}
	return targets;
}

/** SQL that sets one role's password; the caller sends it on stdin, never argv. */
export function alterRoleSql(role, password) {
	return `ALTER ROLE "${role}" PASSWORD '${password.replaceAll("'", "''")}';\n`;
}

/** Newest mtime (ms) of any file under `dir`, skipping node_modules and dist. */
function newestMtime(dir) {
	let newest = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) newest = Math.max(newest, newestMtime(path));
		else if (entry.isFile()) newest = Math.max(newest, statSync(path).mtimeMs);
	}
	return newest;
}

/** Workspace packages whose dist exists but is older than their src. Missing dists are the CLI's job. */
export function findStalePackages(root) {
	const packagesDir = join(root, "packages");
	if (!existsSync(packagesDir)) return [];
	const stale = [];
	for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = join(packagesDir, entry.name);
		const pkgPath = join(dir, "package.json");
		if (!existsSync(pkgPath)) continue;
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
		if (!pkg.scripts?.build) continue;
		const src = join(dir, "src");
		const dist = join(dir, "dist");
		if (!existsSync(src) || !existsSync(dist)) continue;
		const distFiles = readdirSync(dist, { recursive: true })
			.map((rel) => join(dist, rel))
			.filter((path) => statSync(path).isFile());
		if (distFiles.length === 0) continue;
		const lastBuild = Math.max(...distFiles.map((p) => statSync(p).mtimeMs));
		const inputs = Math.max(newestMtime(src), statSync(pkgPath).mtimeMs);
		if (inputs > lastBuild) stale.push(pkg.name ?? entry.name);
	}
	return stale;
}

/** Host port of a loopback sidecar URL, or null when the sidecar is not local. */
export function localSidecarPort(url) {
	if (!url) return null;
	const parsed = new URL(url);
	if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) return null;
	return Number(parsed.port || 80);
}

// ---------- side effects ----------

function run(cmd, args, options = {}) {
	return spawnSync(cmd, args, { encoding: "utf8", ...options });
}

function docker(args, options) {
	return run("docker", args, options);
}

function dockerUp() {
	return docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
}

function nodeSlug(root) {
	const spec = readFileSync(join(root, ".cogni/repo-spec.yaml"), "utf8");
	const match =
		/^intent:\s*\n(?:[ \t]+.*\n)*?[ \t]+name:\s*["']?([a-z0-9-]+)/m.exec(spec);
	if (!match) throw new Error(".cogni/repo-spec.yaml has no intent.name");
	return match[1];
}

async function waitFor(check, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`${label} not ready after ${timeoutMs / 1000}s`);
}

/** A. Re-align role passwords in an existing volume. Never prints a secret. */
export async function alignRoles(root, env) {
	const volume = `cogni-${nodeSlug(root)}_pg_data`;
	if (docker(["volume", "inspect", volume]).status !== 0) {
		console.log(
			`[local-stack] roles: no ${volume} yet; initdb will create them.`,
		);
		return;
	}
	const targets = roleTargets(env);
	const running = docker([
		"ps",
		"-q",
		"--filter",
		`volume=${volume}`,
	]).stdout.trim();
	let container = running.split("\n")[0];
	let temporary = false;
	if (!container) {
		const started = docker([
			"run",
			"-d",
			"--rm",
			"-v",
			`${volume}:/var/lib/postgresql/data`,
			POSTGRES_IMAGE,
		]);
		if (started.status !== 0)
			throw new Error(
				`could not start Postgres on ${volume}: ${started.stderr}`,
			);
		container = started.stdout.trim();
		temporary = true;
	}
	try {
		await waitFor(
			() =>
				docker(["exec", container, "pg_isready", "-U", "postgres", "-q"])
					.status === 0,
			60_000,
			"Postgres",
		);
		const psql = (sql) =>
			docker(
				[
					"exec",
					"-i",
					container,
					"psql",
					"-U",
					"postgres",
					"-d",
					"postgres",
					"-v",
					"ON_ERROR_STOP=1",
					"-At",
				],
				{ input: sql },
			);
		const read = psql(
			`SELECT rolname, coalesce(rolpassword, '') FROM pg_authid WHERE rolname IN (${targets
				.map((t) => `'${t.role}'`)
				.join(",")});\n`,
		);
		if (read.status !== 0)
			throw new Error("could not read role verifiers as postgres");
		const stored = new Map(
			read.stdout
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const at = line.indexOf("|");
					return [line.slice(0, at), line.slice(at + 1)];
				}),
		);
		for (const { key, role, password } of targets) {
			if (!stored.has(role)) {
				console.warn(
					`[local-stack] roles: ${role} (${key}) is missing from ${volume}; not creating it.`,
				);
				continue;
			}
			if (scramMatches(stored.get(role), password)) continue;
			if (psql(alterRoleSql(role, password)).status !== 0)
				throw new Error(`could not re-align ${role}`);
			console.log(`[local-stack] roles: re-aligned ${role} to ${key}.`);
		}
	} finally {
		if (temporary) docker(["stop", container]);
	}
}

function gitOut(root, args) {
	const out = run("git", args, { cwd: root });
	return out.status === 0 ? out.stdout.trim() : "";
}

/** B. Build (when the sidecar tree changed) and run the paper-trader sidecar. */
export async function startSidecar(root, env, name = SIDECAR_CONTAINER) {
	const port = localSidecarPort(env.PAPER_SIDECAR_URL);
	if (port === null) return;
	const context = join(root, "sidecars/paper-trader");
	const dirty = gitOut(root, ["status", "--porcelain", "--", context]) !== "";
	const tree =
		(gitOut(root, ["rev-parse", "HEAD:sidecars/paper-trader"]) || "unknown") +
		(dirty ? "-dirty" : "");
	const imageTree = docker([
		"image",
		"inspect",
		"--format",
		`{{ index .Config.Labels "${SIDECAR_TREE_LABEL}" }}`,
		SIDECAR_IMAGE,
	]).stdout.trim();
	if (dirty || imageTree !== tree) {
		console.log(`[local-stack] sidecar: building ${SIDECAR_IMAGE} (${tree}).`);
		const built = docker(
			[
				"build",
				"-t",
				SIDECAR_IMAGE,
				"--target",
				"base",
				"--label",
				`${SIDECAR_TREE_LABEL}=${tree}`,
				context,
			],
			{ stdio: "inherit" },
		);
		if (built.status !== 0)
			throw new Error("paper-trader sidecar build failed");
	}
	const imageId = docker([
		"image",
		"inspect",
		"--format",
		"{{.Id}}",
		SIDECAR_IMAGE,
	]).stdout.trim();
	const current = docker([
		"inspect",
		"--format",
		"{{.State.Running}} {{.Image}}",
		name,
	]).stdout.trim();
	if (current !== `true ${imageId}`) {
		docker(["rm", "-f", name]);
		const started = docker([
			"run",
			"-d",
			"--name",
			name,
			"-p",
			`127.0.0.1:${port}:${SIDECAR_CONTAINER_PORT}`,
			SIDECAR_IMAGE,
		]);
		if (started.status !== 0)
			throw new Error(`paper-trader sidecar did not start: ${started.stderr}`);
	}
	await waitFor(
		async () => {
			try {
				return (await fetch(`http://127.0.0.1:${port}/readyz`)).ok;
			} catch {
				return false;
			}
		},
		60_000,
		"paper-trader sidecar",
	);
	console.log(`[local-stack] sidecar: ${name} ready on 127.0.0.1:${port}.`);
}

function cli(args) {
	const result = spawnSync("cogni-local-dev", args, { stdio: "inherit" });
	if (result.error) throw result.error;
	return result.status ?? 1;
}

async function main(argv) {
	const root = process.cwd();
	const [command, ...rest] = argv;
	if (command === "down") {
		const status = cli(["down", ...rest]);
		if (dockerUp()) docker(["rm", "-f", SIDECAR_CONTAINER]);
		return status;
	}
	if (command !== "stack") throw new Error(`unknown command ${command}`);
	// A fresh worktree has no .env.local until the CLI copies the primary clone's; read that one.
	const primary = /^worktree (.+)$/m.exec(
		gitOut(root, ["worktree", "list", "--porcelain"]),
	)?.[1];
	const envPath = [root, primary]
		.filter(Boolean)
		.map((dir) => resolve(dir, ".env.local"))
		.find((path) => existsSync(path));
	if (!envPath) return cli(["stack", ...rest]);
	const env = parseEnv(readFileSync(envPath, "utf8"));
	const args = [...rest];
	const stale = findStalePackages(root);
	if (stale.length > 0 && !args.includes("--build")) {
		console.log(
			`[local-stack] packages: dist older than src in ${stale.join(", ")}; rebuilding.`,
		);
		args.push("--build");
	}
	if (dockerUp()) {
		await alignRoles(root, env);
		await startSidecar(root, env);
	} else {
		console.warn(
			"[local-stack] Docker is down; skipping role alignment and the paper sidecar.",
		);
	}
	return cli(["stack", ...args]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).then(
		(status) => process.exit(status),
		(error) => {
			console.error(`[local-stack] ${error.message}`);
			process.exit(1);
		},
	);
}
