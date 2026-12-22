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

import { spawn, spawnSync } from "node:child_process";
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
// Fallback only: the image of a container already holding the volume wins.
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

/** Workspace packages whose dist exists but is older than src, package.json or build config. Missing dists are the CLI's job. */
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
		const configs = readdirSync(dir)
			.filter((f) => /^(tsup\.config\..+|tsconfig.*\.json)$/.test(f))
			.map((f) => statSync(join(dir, f)).mtimeMs);
		const inputs = Math.max(
			newestMtime(src),
			statSync(pkgPath).mtimeMs,
			...configs,
		);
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

/** Async docker call: unlike spawnSync, it lets SIGINT/SIGTERM handlers run mid-call. */
function dockerAsync(args, { input } = {}) {
	return new Promise((resolveRun) => {
		const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stderr.on("data", (d) => {
			stderr += d;
		});
		child.on("error", (error) =>
			resolveRun({ status: 1, stdout, stderr: String(error) }),
		);
		child.on("close", (status) => resolveRun({ status, stdout, stderr }));
		child.stdin.end(input ?? "");
	});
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

/** Containers (any state) that mount `volume`, as {id, name, state, image}. */
async function volumeHolders(volume) {
	return (
		await dockerAsync([
			"ps",
			"-a",
			"--filter",
			`volume=${volume}`,
			"--format",
			"{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Image}}",
		])
	).stdout
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [id, name, state, image] = line.split("\t");
			return { id, name, state, image };
		});
}

/**
 * A. Re-align role passwords in an existing volume. Never prints a secret.
 * Exactly one postmaster may own the volume: reuse the one running container, else start a
 * named temporary container (the fixed name is the mutex) and stop it on exit or signal.
 */
export async function alignRoles(root, env, envPath = ".env.local") {
	const slug = nodeSlug(root);
	const volume = `cogni-${slug}_pg_data`;
	const tempName = `cogni-${slug}-role-align`;
	if ((await dockerAsync(["volume", "inspect", volume])).status !== 0) {
		console.log(
			`[local-stack] roles: no ${volume} yet; initdb will create them.`,
		);
		return;
	}
	const targets = roleTargets(env);
	let holders = await volumeHolders(volume);
	const leftover = holders.find((h) => h.name === tempName);
	if (leftover) {
		// A crashed earlier run; its postmaster must stop before anything else touches the volume.
		await dockerAsync(["rm", "-f", tempName]);
		holders = await volumeHolders(volume);
	}
	const live = holders.filter(
		(h) => h.state !== "exited" && h.state !== "created" && h.state !== "dead",
	);
	if (live.some((h) => h.state !== "running") || live.length > 1)
		throw new Error(
			`${volume} is held by ${live.map((h) => `${h.name} (${h.state})`).join(", ")}; stop it and retry`,
		);
	let container = live[0]?.id;
	let temporary = false;
	const stopTemp = () => {
		if (temporary) docker(["rm", "-f", tempName]);
		temporary = false;
	};
	const onSignal = (signal) => {
		stopTemp();
		process.exit(signal === "SIGINT" ? 130 : 143);
	};
	if (!container) {
		const image = holders[0]?.image || POSTGRES_IMAGE;
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);
		temporary = true;
		// Self-stop after 120 s, so even a SIGKILLed wrapper leaves no postmaster behind for long.
		const started = await dockerAsync([
			"run",
			"-d",
			"--rm",
			"--name",
			tempName,
			"--label",
			"com.cogni.local-dev.role-align=true",
			"-v",
			`${volume}:/var/lib/postgresql/data`,
			"--entrypoint",
			"timeout",
			image,
			"120",
			"docker-entrypoint.sh",
			"postgres",
		]);
		if (started.status !== 0) {
			temporary = false;
			throw new Error(
				`could not start Postgres on ${volume} (another dev:stack may be aligning): ${started.stderr.trim()}`,
			);
		}
		container = started.stdout.trim();
	}
	try {
		await waitFor(
			async () =>
				(
					await dockerAsync([
						"exec",
						container,
						"pg_isready",
						"-U",
						"postgres",
						"-q",
					])
				).status === 0,
			60_000,
			"Postgres",
		);
		const psql = (sql) =>
			dockerAsync(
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
		const read = await psql(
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
			// Keep a failing statement (which holds the password) out of the server log.
			const result = await psql(
				`SET log_min_error_statement = panic;\nSET log_statement = 'none';\n${alterRoleSql(role, password)}`,
			);
			if (result.status !== 0) throw new Error(`could not re-align ${role}`);
			console.log(
				`[local-stack] roles: re-aligned ${role} to ${key} from ${envPath}.`,
			);
		}
	} finally {
		stopTemp();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
	if ((await dockerAsync(["inspect", tempName])).status === 0)
		throw new Error(`${tempName} still exists; remove it before dev:stack`);
}

function gitOut(root, args) {
	const out = run("git", args, { cwd: root });
	return out.status === 0 ? out.stdout.trim() : "";
}

/** B. Build (when the sidecar tree changed) and run the paper-trader sidecar. */
export async function startSidecar(root, env, name = SIDECAR_CONTAINER) {
	const port = localSidecarPort(env.PAPER_SIDECAR_URL);
	if (port === null) {
		console.warn(
			"[local-stack] sidecar: PAPER_SIDECAR_URL is unset or not loopback; paper orders will not fill locally.",
		);
		return;
	}
	const context = join(root, "sidecars/paper-trader");
	const status = gitOut(root, ["status", "--porcelain", "--", context]);
	const dirty =
		status === ""
			? ""
			: `-dirty-${createHash("sha256")
					.update(status)
					.update(gitOut(root, ["diff", "HEAD", "--", context]))
					.digest("hex")
					.slice(0, 12)}`;
	const tree =
		(gitOut(root, ["rev-parse", "HEAD:sidecars/paper-trader"]) || "unknown") +
		dirty;
	const imageTree = docker([
		"image",
		"inspect",
		"--format",
		`{{ index .Config.Labels "${SIDECAR_TREE_LABEL}" }}`,
		SIDECAR_IMAGE,
	]).stdout.trim();
	if (imageTree !== tree) {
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
	if (current.startsWith("true ") && current !== `true ${imageId}`) {
		// Another worktree's stack may be reading it; never replace a running sidecar.
		console.warn(
			`[local-stack] sidecar: ${name} runs an older image; run pnpm dev:down to refresh it.`,
		);
	} else if (current !== `true ${imageId}`) {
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
		await alignRoles(root, env, envPath);
		try {
			await startSidecar(root, env);
		} catch (error) {
			console.warn(
				`[local-stack] sidecar: ${error.message}; continuing without it (paper orders will not fill).`,
			);
		}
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
