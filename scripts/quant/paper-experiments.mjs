// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Owner-scoped, read-only preview paper experiment inventory. */
import { opendir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const origin = "https://poly-preview.cognidao.org";
const algorithm = "poly.market-maker.two-sided";
const object = (value) =>
	value && typeof value === "object" && !Array.isArray(value) ? value : {};
const safe = (value) => String(value ?? "unknown").replace(/[\r\n|]/g, " ");

/** Report settled economics only when the ledger proves the requested scope and cutoff. */
function assess(entry, pnl, control, start, end) {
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
	let noActivity = false;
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
	) {
		noActivity = true;
		net = "0 USDC trading (no settled sample)";
	} else if (economicsComplete && s.markets === 0)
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
	return {
		p,
		a,
		s,
		l,
		scoped,
		activityComplete,
		economicsComplete,
		lineage,
		noActivity,
		net,
		status,
	};
}

/** Report settled economics only when the ledger proves the requested scope and cutoff. */
export function summarize(entry, pnl, control, start, end) {
	const { net, status, activityComplete, a } = assess(
		entry,
		pnl,
		control,
		start,
		end,
	);
	const fills =
		activityComplete &&
		Number.isSafeInteger(a.filled_orders) &&
		a.filled_orders >= 0
			? a.filled_orders
			: null;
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
	if (!response.ok || Number(response.headers.get("content-length")) > 262144) {
		await response.body?.cancel().catch(() => {});
		throw new Error("owner response unavailable");
	}
	const reader = response.body?.getReader();
	if (!reader) throw new Error("owner response unavailable");
	let bytes = 0;
	const chunks = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 262144) throw new Error("owner response too large");
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function readEntry(entry, start, end) {
	let key;
	if (entry.keyFile) {
		try {
			const info = await stat(entry.keyFile);
			if (info.isFile() && info.size <= 8192 && (info.mode & 0o077) === 0)
				key = await readFile(entry.keyFile, "utf8");
		} catch {
			/* Missing credentials remain unavailable. */
		}
	} else key = process.env[entry.keyEnv];
	if (!key || key.length > 8192) return { pnl: null, control: null };
	const q = new URLSearchParams({
		billing_account_id: entry.account,
		algorithm_id: algorithm,
		mode: "paper",
		window_start: start,
		window_end: end,
	});
	const account = new URLSearchParams({ billing_account_id: entry.account });
	const [pnl, control] = await Promise.allSettled([
		get(`/api/v1/poly/account/algorithm-net-pnl?${q}`, key),
		get(`/api/v1/poly/account/algorithms?${account}`, key),
	]);
	return {
		pnl: pnl.status === "fulfilled" ? pnl.value : null,
		control: control.status === "fulfilled" ? control.value : null,
	};
}
export async function list(entries, now = new Date()) {
	const end = now.toISOString(),
		start = new Date(now.getTime() - 86400000).toISOString();
	await Promise.all(
		validate(entries).map(async (entry) => {
			const { pnl, control } = await readEntry(entry, start, end);
			console.log(summarize(entry, pnl, control, start, end));
		}),
	);
}

const count = (value) =>
	Number.isSafeInteger(value) && value >= 0 ? value : null;
const money = (value) =>
	typeof value === "number" && Number.isFinite(value) ? value : null;
const pin = (value) =>
	typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value)
		? value
		: null;

/** Allowlisted owner-side evidence only. This export cannot authorize automated effects. */
export function redactedReview(entry, pnl, control, start, end, index = 0) {
	const f = assess(entry, pnl, control, start, end),
		c = object(control);
	const e = object(c.experiment),
		row = object(c.algorithms?.[0]);
	const enrollment =
		c.environment === "preview" &&
		c.billing_account_id === entry.account &&
		c.complete === true &&
		typeof entry.experimentId === "string" &&
		typeof entry.arm === "string" &&
		e.experimentId === entry.experimentId &&
		e.arm === entry.arm &&
		["first_order", "continuous"].includes(entry.stopPolicy) &&
		e.stopPolicy === entry.stopPolicy &&
		Number.isFinite(Date.parse(entry.stopAt)) &&
		Date.parse(e.stopAt) === Date.parse(entry.stopAt);
	const pinsValid = pin(entry.version) !== null && pin(entry.config) !== null;
	const noActivity = f.noActivity;
	const attributable = enrollment && pinsValid && (f.lineage || noActivity);
	const activityKnown = attributable && f.activityComplete;
	const settledKnown =
		attributable &&
		f.economicsComplete &&
		f.lineage &&
		count(f.s.markets) > 0 &&
		count(f.s.fills) !== null;
	const controlKnown =
		enrollment &&
		pinsValid &&
		f.status !== "unknown" &&
		row.configStatus === "available" &&
		// Inventory IDs identify the controller; ledger IDs additionally carry revision and condition.
		row.assignmentId === "market-maker:preview" &&
		entry.controlConfig !== null &&
		typeof entry.controlConfig === "object" &&
		isDeepStrictEqual(row.effectiveConfig, entry.controlConfig) &&
		typeof entry.buildSha === "string" &&
		/^[a-f0-9]{40,64}$/.test(entry.buildSha) &&
		row.observation?.buildSha === entry.buildSha &&
		Number.isSafeInteger(row.observation?.leaderEpoch) &&
		row.observation.leaderEpoch >= 0 &&
		Number.isSafeInteger(row.revision) &&
		row.revision >= 0 &&
		Number.isFinite(Date.parse(row.observation?.observedAt)) &&
		// These are independent reads: a control observation may follow the P&L snapshot.
		Number.isFinite(Date.parse(c.evaluatedAt)) &&
		Date.parse(c.evaluatedAt) >= Date.parse(end) &&
		Date.parse(row.observation.observedAt) <= Date.parse(c.evaluatedAt) &&
		((f.status === "STOPPED" && row.stopStatus === "confirmed") ||
			Date.parse(row.observation.freshUntil) >= Date.parse(c.evaluatedAt)) &&
		((f.status === "ENABLED" && row.desiredEnabled === true) ||
			((f.status === "STOPPED" || f.status === "STOPPING") &&
				row.desiredEnabled === false));
	const observedAt = row.observation?.observedAt;
	const reasons = [];
	if (!pnl || !control) reasons.push("owner_read_unavailable");
	if (!enrollment) reasons.push("enrollment_unproven");
	if (!pinsValid) reasons.push("pins_unavailable");
	if (!f.scoped) reasons.push("paper_window_scope_unproven");
	if (!f.lineage && !noActivity) reasons.push("lineage_unproven");
	if (!activityKnown) reasons.push("activity_unavailable");
	if (!f.economicsComplete) reasons.push("economics_incomplete");
	if (f.scoped && f.s.markets === 0) reasons.push("no_settled_sample");
	if (!controlKnown) reasons.push("control_unavailable");
	if (entry.stopPolicy === "first_order") reasons.push("execution_check_only");
	return {
		armRef: `arm-${String(index + 1).padStart(3, "0")}`,
		algorithmId: algorithm,
		algorithmVersion: pin(entry.version),
		configDigest: pin(entry.config),
		stopPolicy: ["first_order", "continuous"].includes(entry.stopPolicy)
			? entry.stopPolicy
			: null,
		evidence: {
			enrollment: enrollment ? "matched" : "unknown",
			lineage:
				f.lineage && attributable
					? "matched"
					: noActivity && attributable
						? "empty"
						: "unknown",
			window: f.scoped ? "matched" : "unknown",
			reasons,
			diagnostics: {
				unknownFeeFills: f.scoped ? count(f.s.unknown_fee_fills) : null,
				unknownFillSizes: f.scoped ? count(f.s.fill_size_unknown) : null,
				outcomeConflicts: f.scoped ? count(f.s.outcome_conflicts) : null,
				lookbackComplete:
					f.scoped && typeof f.s.lookback_complete === "boolean"
						? f.s.lookback_complete
						: null,
			},
		},
		readiness: {
			status:
				controlKnown && ["ENABLED", "STOPPED", "STOPPING"].includes(f.status)
					? f.status
					: null,
			observedAt:
				controlKnown && Number.isFinite(Date.parse(observedAt))
					? new Date(observedAt).toISOString()
					: null,
			retired:
				enrollment && Number.isFinite(Date.parse(e.retiredAt))
					? true
					: enrollment && e.retiredAt === null
						? false
						: null,
			deadlineExpired: enrollment
				? Date.parse(e.stopAt) <= Date.parse(end)
				: null,
		},
		activity: {
			placedOrders: activityKnown ? count(f.a.placed_orders) : null,
			filledOrders: activityKnown ? count(f.a.filled_orders) : null,
			filledMarkets: activityKnown ? count(f.a.filled_markets) : null,
		},
		open: {
			markets:
				activityKnown && f.a.open_cost_complete === true
					? count(object(f.p.open).markets)
					: null,
			costUsdc:
				activityKnown && f.a.open_cost_complete === true
					? money(object(f.p.open).cost_usdc)
					: null,
			positions:
				activityKnown && f.a.open_positions_complete === true
					? count(f.a.open_positions)
					: null,
		},
		settled: {
			markets: settledKnown ? count(f.s.markets) : null,
			fills: settledKnown ? count(f.s.fills) : null,
			buyCostUsdc: settledKnown ? money(f.s.buy_cost_usdc) : null,
			sellProceedsUsdc: settledKnown ? money(f.s.sell_proceeds_usdc) : null,
			settlementUsdc: settledKnown ? money(f.s.settlement_usdc) : null,
			feesUsdc: settledKnown ? money(f.s.fees_usdc) : null,
			netPnlUsdc: settledKnown ? money(f.s.net_pnl_usdc) : null,
		},
	};
}

/** At most 20 owners / 40 authenticated GETs; arm references correlate only within this export. */
export async function exportReview(entries, now = new Date()) {
	if (entries.length > 20) throw new Error("export exceeds 20 entries");
	validate(entries);
	const end = now.toISOString(),
		start = new Date(now.getTime() - 86400000).toISOString();
	const arms = [];
	for (const entry of entries) {
		const { pnl, control } = await readEntry(entry, start, end);
		arms.push(redactedReview(entry, pnl, control, start, end, arms.length));
	}
	return {
		schemaVersion: "poly.paper-review-export.v1",
		environment: "preview",
		mode: "paper",
		purpose: "owner_export_for_review",
		authority: "untrusted_for_automated_effects",
		correlationScope: "this_export_only",
		paperFidelity: "unproven",
		sources: [
			"poly.account.algorithm-net-pnl.v1",
			"poly.account.algorithms.v1",
		],
		window: { start, end },
		arms,
	};
}

async function main() {
	const [command, inventory, alias] = process.argv.slice(2);
	if (["list-root", "export-root"].includes(command) && inventory) {
		const exporting = command === "export-root";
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
					experimentId: spec.experimentId,
					arm: spec.arm,
					stopAt: spec.stopAt,
					account: owner.account,
					keyFile: owner.credentialRef,
					version: spec.version,
					config: spec.configDigest,
					controlConfig: spec.config,
					buildSha: spec.buildSha,
					createdAt: owner.createdAt,
					assignmentIds: enabled
						? [started.revision, enabled.revision].map(
								(revision) =>
									`market-maker:preview:r${revision}:${spec.config.market.conditionId}`,
							)
						: [],
				});
			} catch {
				if (!exporting)
					console.log(
						`${safe(dir.name)} | policy unknown | 24h P&L unknown | fills unknown | registration or inventory incomplete`,
					);
				entries.push(null);
			}
		}
		if (exporting) {
			const report = await exportReview(entries.filter(Boolean));
			console.log(
				JSON.stringify({
					...report,
					inventory: {
						incompleteEntries: entries.filter((entry) => !entry).length,
						more,
						nextOffset: more ? offset + entries.length : null,
						order: "directory_order_may_change",
					},
				}),
			);
			return;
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
			"Usage: node scripts/quant/paper-experiments.mjs list <private-inventory.json> | status <private-inventory.json> <alias> | list-root <private-root> [offset] | export-root <private-root> [offset]",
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
		console.error(
			process.argv[2] === "export-root"
				? "paper review export failed"
				: e.message,
		);
		process.exitCode = 1;
	});
