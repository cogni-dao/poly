// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Owner-scoped, read-only preview paper experiment inventory. */
import { opendir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const origin = "https://poly-preview.cognidao.org";
const algorithm = "poly.market-maker.two-sided";
const object = (value) =>
	value && typeof value === "object" && !Array.isArray(value) ? value : {};
const safe = (value) => String(value ?? "unknown").replace(/[\r\n|]/g, " ");

/** Report settled economics only when the ledger proves the requested scope and cutoff. */
export function summarize(entry, pnl, control, start, end) {
	const p = object(pnl),
		a = object(p.activity),
		s = object(p.settled),
		l = object(p.lineage);
	const scoped =
		p.billing_account_id === entry.account &&
		p.algorithm_id === algorithm &&
		p.mode === "paper" &&
		p.window_start === start &&
		p.window_end === end &&
		Array.isArray(p.modes) &&
		p.modes.every((m) => m === "paper") &&
		Number.isFinite(Date.parse(p.read_at)) &&
		Date.parse(p.read_at) >= Date.parse(end);
	const activityComplete =
		scoped && a.as_of_complete === true && a.execution_window_complete === true;
	const fills =
		activityComplete &&
		Number.isSafeInteger(a.filled_orders) &&
		a.filled_orders >= 0
			? a.filled_orders
			: null;
	const economicsComplete =
		activityComplete &&
		s.lookback_complete === true &&
		[
			"unknown_fee_fills",
			"fill_size_unknown",
			"net_short_tokens",
			"outcome_conflicts",
			"lookback_truncated",
		].every((k) => s[k] === 0) &&
		(p.outcomes_as_of === null ||
			(Number.isFinite(Date.parse(p.outcomes_as_of)) &&
				Date.parse(p.outcomes_as_of) <= Date.parse(end)));
	const lineage =
		l.complete === true &&
		l.algorithm_version_id === entry.version &&
		l.config_hash === entry.config &&
		Array.isArray(l.assignment_ids) &&
		l.assignment_ids.length > 0 &&
		l.assignment_ids.every((id) => entry.assignmentIds.includes(id));
	let net = "unknown";
	if (
		economicsComplete &&
		lineage &&
		Number.isFinite(s.net_pnl_usdc) &&
		s.markets > 0
	)
		net = `${s.net_pnl_usdc} USDC settled`;
	else if (
		economicsComplete &&
		(lineage ||
			(Array.isArray(l.assignment_ids) &&
				l.assignment_ids.length === 0 &&
				l.algorithm_version_id == null &&
				l.config_hash == null)) &&
		fills === 0 &&
		a.open_positions_complete === true &&
		a.open_positions === 0 &&
		s.fills === 0 &&
		s.markets === 0 &&
		object(p.open).markets === 0 &&
		object(p.open).cost_usdc === 0 &&
		Date.parse(entry.createdAt) <= Date.parse(end) &&
		Number.isFinite(Date.parse(p.lookback_start)) &&
		Date.parse(p.lookback_start) <= Date.parse(entry.createdAt)
	)
		net = "0 USDC trading (no settled sample)";
	else if (economicsComplete && s.markets === 0)
		net = "unknown (no settled sample)";
	const c = object(control),
		rows = c.algorithms;
	let status = "unknown";
	if (
		c.environment === "preview" &&
		c.billing_account_id === entry.account &&
		c.complete === true &&
		Array.isArray(rows) &&
		rows.length === 1
	) {
		const row = object(rows[0]),
			observation = object(row.observation);
		const stopped =
			row.desiredEnabled === false &&
			row.stopStatus === "confirmed" &&
			observation.status === "STOPPED";
		const fresh =
			Number.isFinite(Date.parse(observation.freshUntil)) &&
			Date.parse(observation.freshUntil) >= Date.parse(end);
		if (
			row.algorithmId === algorithm &&
			observation.observedRevision === row.revision &&
			observation.availabilityReason === null &&
			(stopped || fresh) &&
			typeof observation.status === "string"
		)
			status = observation.status;
	}
	return `${safe(entry.alias)} | policy ${safe(entry.stopPolicy)} | 24h P&L ${net} | fills ${fills ?? "unknown"} | orders ${activityComplete && Number.isSafeInteger(a.placed_orders) ? a.placed_orders : "unknown"} | ${safe(status)} | ${safe(entry.version).slice(0, 15)} / ${safe(entry.config).slice(0, 15)}`;
}

function validate(entries) {
	if (!Array.isArray(entries)) throw new Error("inventory must be an array");
	const aliases = new Set(),
		accounts = new Set();
	for (const e of entries) {
		if (
			!e ||
			!/^[a-zA-Z0-9_-]+$/.test(e.alias) ||
			!(typeof e.keyFile === "string" || /^[A-Z][A-Z0-9_]*$/.test(e.keyEnv)) ||
			typeof e.account !== "string" ||
			typeof e.version !== "string" ||
			typeof e.config !== "string" ||
			!Array.isArray(e.assignmentIds) ||
			!Number.isFinite(Date.parse(e.createdAt)) ||
			aliases.has(e.alias) ||
			accounts.has(e.account)
		)
			throw new Error("invalid or duplicate inventory entry");
		aliases.add(e.alias);
		accounts.add(e.account);
	}
	return entries;
}
async function readJson(path) {
	const info = await stat(path);
	if (!info.isFile() || info.size > 1048576)
		throw new Error("inventory entry exceeds 1 MiB");
	return JSON.parse(await readFile(path, "utf8"));
}
async function get(path, key) {
	const response = await fetch(new URL(path, origin), {
		headers: { Authorization: `Bearer ${key}` },
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}
export async function list(entries, now = new Date()) {
	const end = now.toISOString(),
		start = new Date(now.getTime() - 86400000).toISOString();
	await Promise.all(
		validate(entries).map(async (entry) => {
			let key;
			if (entry.keyFile) {
				try {
					const info = await stat(entry.keyFile);
					if (info.isFile() && info.size <= 8192 && (info.mode & 0o077) === 0)
						key = await readFile(entry.keyFile, "utf8");
				} catch {
					/* Missing credentials are reported as unknown. */
				}
			} else key = process.env[entry.keyEnv];
			if (!key) {
				console.log(
					`${safe(entry.alias)} | policy ${safe(entry.stopPolicy)} | ${safe(entry.version)} / ${safe(entry.config)} | 24h P&L unknown | fills unknown | unknown`,
				);
				return;
			}
			const q = new URLSearchParams({
				billing_account_id: entry.account,
				algorithm_id: algorithm,
				mode: "paper",
				window_start: start,
				window_end: end,
			});
			const account = new URLSearchParams({
				billing_account_id: entry.account,
			});
			const [pnl, control] = await Promise.allSettled([
				get(`/api/v1/poly/account/algorithm-net-pnl?${q}`, key),
				get(`/api/v1/poly/account/algorithms?${account}`, key),
			]);
			console.log(
				summarize(
					entry,
					pnl.status === "fulfilled" ? pnl.value : null,
					control.status === "fulfilled" ? control.value : null,
					start,
					end,
				),
			);
		}),
	);
}
async function main() {
	const [command, inventory, alias] = process.argv.slice(2);
	if (command === "list-root" && inventory) {
		const offset = alias === undefined ? 0 : Number(alias);
		if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000)
			throw new Error("invalid offset");
		const entries = [],
			directory = await opendir(inventory);
		let index = 0,
			scanned = 0,
			more = false;
		for await (const dir of directory) {
			if (++scanned > 10000) throw new Error("directory scan limit reached");
			if (!dir.isDirectory()) continue;
			if (index++ < offset) continue;
			if (entries.length >= 20) {
				more = true;
				break;
			}
			try {
				const base = resolve(inventory, dir.name);
				const spec = await readJson(resolve(base, "spec.json"));
				const owner = await readJson(resolve(base, "owner.json"));
				const started = await readJson(resolve(base, "run-started.json")).catch(
					() => null,
				);
				const enabled = started
					? await readJson(
							resolve(base, `enable-${started.revision}-response.json`),
						).catch(() => null)
					: null;
				entries.push({
					alias: spec.alias,
					stopPolicy: spec.stopPolicy,
					account: owner.account,
					keyFile: owner.credentialRef,
					version: spec.version,
					config: spec.configDigest,
					createdAt: owner.createdAt,
					assignmentIds: enabled
						? [started.revision, enabled.revision].map(
								(revision) =>
									`market-maker:preview:r${revision}:${spec.config.market.conditionId}`,
							)
						: [],
				});
			} catch {
				console.log(
					`${safe(dir.name)} | policy unknown | 24h P&L unknown | fills unknown | registration or inventory incomplete`,
				);
				entries.push(null);
			}
		}
		await list(entries.filter(Boolean));
		if (more)
			console.log(
				`next offset ${offset + entries.length} (directory order may change)`,
			);
		return;
	}
	if (
		!["list", "status"].includes(command) ||
		!inventory ||
		(command === "status" && !alias)
	)
		throw new Error(
			"Usage: node scripts/quant/paper-experiments.mjs list <private-inventory.json> | status <private-inventory.json> <alias>",
		);
	const fileInfo = await stat(inventory);
	if (fileInfo.size > 1048576) throw new Error("inventory exceeds 1 MiB");
	const entries = validate(JSON.parse(await readFile(inventory, "utf8")));
	if (entries.length > 1000) throw new Error("inventory exceeds 1000 entries");
	const offset = command === "list" && alias !== undefined ? Number(alias) : 0;
	if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000)
		throw new Error("invalid offset");
	const selected =
		command === "status"
			? entries.filter((e) => e.alias === alias)
			: entries.slice(offset, offset + 20);
	if (command === "list" && entries.length > offset + 20)
		console.log(`next offset ${offset + 20} of ${entries.length}`);
	if (command === "status" && selected.length !== 1)
		throw new Error("alias not found");
	await list(selected);
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
	main().catch((e) => {
		console.error(e.message);
		process.exitCode = 1;
	});
