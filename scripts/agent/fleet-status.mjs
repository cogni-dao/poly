#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
//
// One fleet status read per environment (task.1791071233): GET /api/v1/poly/fleet/maker-status
// on every environment in fleet-envs.json, printed as one JSON array.
//
//   pnpm fleet:status [--window-minutes=60] [--env=production,preview]
//
// Each entry is { env, http_status, response }: `response` is the server's body, unchanged
// (`poly.fleet-status.v1` on 200). Keys come from the clone-root .env.cogni by variable name;
// they never appear in argv or in the output. A missing key or a failed request is an entry
// with http_status null and an `error` code, never a number.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

function readEnvFile(path) {
	const values = new Map();
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return values;
	}
	for (const line of text.split("\n")) {
		const match =
			/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
		if (!match) continue;
		let value = match[2];
		if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
		values.set(match[1], value);
	}
	return values;
}

function parseArgs(argv) {
	const out = { windowMinutes: undefined, envs: undefined };
	for (const arg of argv) {
		let m = /^--window-minutes=(\d+)$/.exec(arg);
		if (m) {
			out.windowMinutes = Number(m[1]);
			continue;
		}
		m = /^--env=(.+)$/.exec(arg);
		if (m) {
			out.envs = m[1]
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			continue;
		}
		console.error(`unknown argument: ${arg}`);
		process.exit(2);
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));
const table = JSON.parse(
	readFileSync(resolve(here, "fleet-envs.json"), "utf8"),
);
const keys = readEnvFile(resolve(root, ".env.cogni"));
const selected = args.envs
	? table.filter((row) => args.envs.includes(row.env))
	: table;
if (args.envs && selected.length !== args.envs.length) {
	console.error(
		`unknown env in --env; known: ${table.map((r) => r.env).join(", ")}`,
	);
	process.exit(2);
}

async function readOne(row) {
	const key = keys.get(row.key_var) ?? process.env[row.key_var];
	if (!key)
		return {
			env: row.env,
			http_status: null,
			error: "key_missing",
			key_var: row.key_var,
		};
	const url = new URL("/api/v1/poly/fleet/maker-status", row.base_url);
	if (args.windowMinutes !== undefined) {
		url.searchParams.set("window_minutes", String(args.windowMinutes));
	}
	try {
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${key}`, accept: "application/json" },
			signal: AbortSignal.timeout(30_000),
		});
		const text = await res.text();
		let response;
		try {
			response = JSON.parse(text);
		} catch {
			response = text;
		}
		return { env: row.env, http_status: res.status, response };
	} catch (error) {
		return {
			env: row.env,
			http_status: null,
			error:
				error instanceof Error && error.name === "TimeoutError"
					? "timeout"
					: "request_failed",
		};
	}
}

// One environment at a time: each read holds a one-connection pool on its own node.
const entries = [];
for (const row of selected) entries.push(await readOne(row));
process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
