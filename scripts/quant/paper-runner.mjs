// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Preview-only isolated owner lifecycle. A run never resumes after interruption. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const origin = "https://poly-preview.cognidao.org";
const algorithm = "poly.market-maker.two-sided";
const assert = (ok, message) => {
	if (!ok) throw new Error(message);
};
const same = (a, b) => JSON.stringify(sort(a)) === JSON.stringify(sort(b));
function sort(x) {
	return Array.isArray(x)
		? x.map(sort)
		: x && typeof x === "object"
			? Object.fromEntries(
					Object.keys(x)
						.sort()
						.map((k) => [k, sort(x[k])]),
				)
			: x;
}
async function request(path, key, body) {
	const r = await fetch(new URL(path, origin), {
		method: body === undefined ? "GET" : "POST",
		headers: {
			...(key ? { Authorization: `Bearer ${key}` } : {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	if (!r.ok) throw new Error(`${path.split("?")[0]} HTTP ${r.status}`);
	return r.json();
}
/** Publication verbs (task.1791071148): returns the status and body; never throws on a refusal. */
async function publicationRequest(method, key, body) {
	const r = await fetch(new URL("/api/v1/poly/paper-account/publication", origin), {
		method,
		headers: {
			Authorization: `Bearer ${key}`,
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	return { status: r.status, body: await r.json().catch(() => ({})) };
}
export const PUBLICATION_ALIAS = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * Publish (or unpublish, `--confirm` required: it is final) this owner's paper-only account to
 * the node metric engine. Changes no control, grant or connection. Keeps the returned
 * `publication_id` in the private run directory; reviewed metric rows pin it.
 */
async function publication(dir, action, extra) {
	const key = (await readFile(join(dir, "credential"), "utf8")).trim();
	assert(key, "owner credentials unavailable");
	if (action === "unpublish") {
		assert(
			extra === "--confirm",
			"unpublish is final for this account: rerun with --confirm",
		);
		const r = await publicationRequest("DELETE", key);
		assert(r.status === 200, `unpublish refused: HTTP ${r.status} ${r.body.error ?? ""}`);
		await writeFile(join(dir, "unpublished.json"), JSON.stringify(r.body, null, 2), {
			mode: 0o600,
			flag: "wx",
		});
		console.log(JSON.stringify(r.body, null, 2));
		return;
	}
	const alias = extra ?? dir.split(/[\\/]/).pop();
	assert(PUBLICATION_ALIAS.test(alias), "publication alias must match ^[a-z0-9][a-z0-9-]{0,31}$");
	const r = await publicationRequest("POST", key, { alias });
	assert(
		r.status === 201 || r.status === 200,
		`publish refused: HTTP ${r.status} ${r.body.error ?? ""}`,
	);
	const path = join(dir, "publication.json");
	const prior = await read(path).catch(() => null);
	if (prior)
		assert(
			prior.publication_id === r.body.publication_id,
			"publication.json names another publication_id",
		);
	else await save(path, r.body);
	console.log(JSON.stringify(r.body, null, 2));
}
const save = (path, data) =>
	writeFile(path, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
export const digest = (value) =>
	`sha256:${createHash("sha256")
		.update(JSON.stringify(sort(value)))
		.digest("hex")}`;
export function validate(spec, requireFuture = true) {
	assert(
		spec &&
			/^[a-zA-Z0-9_-]{1,32}$/.test(spec.alias) &&
			/^[a-zA-Z0-9_-]{1,60}$/.test(spec.arm) &&
			typeof spec.experimentId === "string" &&
			spec.experimentId.length > 0 &&
			spec.experimentId.length <= 120 &&
			spec.experimentId === spec.experimentId.trim().normalize("NFC") &&
			["first_order", "continuous"].includes(spec.stopPolicy),
		"invalid experiment identity",
	);
	assert(
		Number.isFinite(Date.parse(spec.stopAt)) &&
			(!requireFuture ||
				(Date.parse(spec.stopAt) > Date.now() &&
					Date.parse(spec.stopAt) <= Date.now() + 86400000)),
		"stop deadline must be within 24 hours",
	);
	assert(
		/^[a-f0-9]{40,64}$/.test(spec.buildSha) &&
			/^sha256:[a-f0-9]{64}$/.test(spec.version) &&
			/^sha256:[a-f0-9]{64}$/.test(spec.configDigest),
		"invalid build or config pins",
	);
	assert(
		spec.config?.market?.kind === "condition" &&
			typeof spec.config.market.conditionId === "string" &&
			spec.config.market.conditionId.length > 0 &&
			spec.config.maxMarkets === 1 &&
			spec.config.config?.engineVersion === "v1" &&
			Array.isArray(spec.tokenIds) &&
			spec.tokenIds.length === 2 &&
			spec.tokenIds.every((x) => typeof x === "string" && x.length > 0) &&
			spec.tokenIds[0] !== spec.tokenIds[1],
		"one pinned v1 condition and two token IDs required",
	);
	assert(
		digest(spec.config.config) === spec.configDigest &&
			digest({
				algorithm_id: algorithm,
				implementation_revision: spec.buildSha,
				code_version: "market-maker/two-sided-v1",
				input_contract_version: "market-maker-facts-v2",
				config_schema_version: "market-maker-config-v5",
				config_hash: spec.configDigest,
			}) === spec.version,
		"version or config digest mismatch",
	);
	return spec;
}
const enrollment = (spec) => ({
	experimentId: spec.experimentId,
	arm: spec.arm,
	stopPolicy: spec.stopPolicy,
	stopAt: new Date(spec.stopAt).toISOString(),
});
export function verifyEnrollmentIdentity(actual, spec) {
	return (
		actual &&
		Number.isFinite(Date.parse(actual.stopAt)) &&
		same(
			{
				experimentId: actual.experimentId,
				arm: actual.arm,
				stopPolicy: actual.stopPolicy,
				stopAt: new Date(actual.stopAt).toISOString(),
			},
			enrollment(spec),
		)
	);
}
export function verifyEnrollment(actual, spec) {
	return verifyEnrollmentIdentity(actual, spec) && actual.retiredAt === null;
}
async function context(dir) {
	const spec = validate(await read(join(dir, "spec.json")), false),
		owner = await read(join(dir, "owner.json"));
	const key = await readFile(join(dir, "credential"), "utf8");
	assert(
		key && typeof owner.account === "string",
		"owner credentials unavailable",
	);
	return { spec, owner, key };
}
async function controlInventory(ctx) {
	const q = new URLSearchParams({ billing_account_id: ctx.owner.account });
	const result = await request(`/api/v1/poly/account/algorithms?${q}`, ctx.key);
	assert(
		result.environment === "preview" &&
			result.billing_account_id === ctx.owner.account &&
			result.complete === true &&
			Array.isArray(result.algorithms),
		"control scope unknown",
	);
	return result;
}
export function verifyActiveEnrollment(actual, spec) {
	return Boolean(
		verifyEnrollment(actual, spec) &&
			actual.perOrderUsdcCap === 8 &&
			actual.dailyUsdcCap === 10000,
	);
}
async function enrolled(ctx) {
	const result = await controlInventory(ctx);
	assert(
		verifyActiveEnrollment(result.experiment, ctx.spec),
		"enrollment or active grant caps missing or changed",
	);
	return result;
}
async function controls(ctx) {
	return (await controlInventory(ctx)).algorithms;
}
export async function command(dir, ctx, action, revision, config) {
	const name = `${action}-${revision}`;
	const pending = join(dir, `${name}-pending.json`),
		completed = join(dir, `${name}-response.json`);
	let body = {
		billing_account_id: ctx.owner.account,
		algorithm_id: algorithm,
		action,
		expected_revision: revision,
		idempotency_key: `paper-${action}-${randomUUID()}`,
		...(config ? { config } : {}),
	};
	try {
		await save(pending, body);
	} catch (e) {
		if (e.code !== "EEXIST" || action !== "disable") throw e;
		body = await read(pending);
		assert(
			body.billing_account_id === ctx.owner.account &&
				body.algorithm_id === algorithm &&
				body.action === action &&
				body.expected_revision === revision &&
				typeof body.idempotency_key === "string",
			"pending command mismatch",
		);
	}
	try {
		const previous = await read(completed);
		assert(previous.revision === revision + 1, "unexpected command revision");
		return previous;
	} catch (e) {
		if (e.code !== "ENOENT") throw e;
	}
	const response = await request(
		"/api/v1/poly/account/algorithms",
		ctx.key,
		body,
	);
	assert(response.revision === revision + 1, "unexpected command revision");
	try {
		await save(completed, response);
	} catch (e) {
		if (e.code !== "EEXIST") throw e;
	}
	return response;
}
async function retire(dir, ctx) {
	const inventory = await controlInventory(ctx);
	const row = inventory.algorithms[0];
	assert(
		verifyEnrollmentIdentity(inventory.experiment, ctx.spec) &&
			inventory.algorithms.length === 1 &&
			row.algorithmId === algorithm &&
			row.desiredEnabled === false &&
			row.stopStatus === "confirmed" &&
			row.observation?.status === "STOPPED" &&
			row.observation.observedRevision === row.revision &&
			same(row.effectiveConfig, ctx.spec.config),
		"enrollment identity or current stop mismatch",
	);
	const q = new URLSearchParams({ billing_account_id: ctx.owner.account });
	const portfolio = await request(
		`/api/v1/poly/account/portfolio-snapshot?${q}`,
		ctx.key,
	);
	const receipt = await read(join(dir, "provision-receipt.json"));
	assert(
		portfolio.overview?.account_kind === "paper" &&
			typeof receipt.address === "string" &&
			receipt.address.length > 0 &&
			portfolio.overview.address?.toLowerCase() ===
				receipt.address?.toLowerCase() &&
			portfolio.overview.open_orders === 0,
		"zero-open paper account evidence required",
	);
	const pending = join(dir, `retire-${row.revision}-pending.json`);
	let body = {
		billing_account_id: ctx.owner.account,
		algorithm_id: algorithm,
		action: "disable",
		retire: true,
		expected_revision: row.revision,
		idempotency_key: `paper-retire-${randomUUID()}`,
	};
	try {
		if (inventory.experiment.retiredAt !== null) {
			body = await read(pending);
		} else {
			await save(pending, body);
		}
	} catch (e) {
		if (e.code !== "EEXIST") throw e;
		body = await read(pending);
	}
	assert(
		body.billing_account_id === ctx.owner.account &&
			body.algorithm_id === algorithm &&
			body.action === "disable" &&
			body.retire === true &&
			body.expected_revision === row.revision &&
			typeof body.idempotency_key === "string" &&
			body.idempotency_key.startsWith("paper-retire-"),
		"pending retirement mismatch",
	);
	const response = await request(
		"/api/v1/poly/account/algorithms",
		ctx.key,
		body,
	);
	assert(
		response.status === "accepted" && response.revision === row.revision,
		"unexpected retirement response",
	);
	const after = await controlInventory(ctx);
	assert(
		verifyEnrollmentIdentity(after.experiment, ctx.spec) &&
			Number.isFinite(Date.parse(after.experiment.retiredAt)) &&
			after.algorithms.length === 1 &&
			after.algorithms[0].algorithmId === algorithm &&
			after.algorithms[0].revision === row.revision,
		"retired readback mismatch",
	);
	console.log(
		`${ctx.spec.alias}: retirement verified at revision ${row.revision}`,
	);
}
export async function requireCapability(buildSha) {
	const version = await request("/version");
	assert(
		version.buildSha === buildSha,
		"reviewed build mismatch before registration",
	);
}
export async function enroll(root, input) {
	const info = await stat(root);
	assert(
		info.isDirectory() && (info.mode & 0o077) === 0,
		"root must be a private directory",
	);
	const spec = validate(await read(input));
	spec.stopAt = new Date(spec.stopAt).toISOString();
	const dir = join(root, spec.alias);
	await requireCapability(spec.buildSha);
	// Keep this private reservation even if registration or provisioning is uncertain.
	const reservation = digest([origin, spec.experimentId, spec.arm]).slice(7);
	await save(join(root, `reservation-${reservation}.json`), {
		origin,
		experimentId: spec.experimentId,
		arm: spec.arm,
		alias: spec.alias,
		credentialRef: join(dir, "credential"),
	});
	// The exclusive directory and marker quarantine ambiguous registration, including process crashes.
	await mkdir(dir, { mode: 0o700 });
	await save(join(dir, "spec.json"), spec);
	await save(join(dir, "registration-pending.json"), {
		at: new Date().toISOString(),
	});
	const registration = await request("/api/v1/agent/register", null, {
		name: `poly-paper-${spec.alias}-${randomUUID()}`,
	});
	assert(
		typeof registration.apiKey === "string" &&
			typeof registration.userId === "string" &&
			typeof registration.billingAccountId === "string",
		"registration uncertain; alias quarantined",
	);
	await writeFile(join(dir, "credential"), registration.apiKey, {
		mode: 0o600,
		flag: "wx",
	});
	await save(join(dir, "owner.json"), {
		owner: registration.userId,
		account: registration.billingAccountId,
		credentialRef: join(dir, "credential"),
		createdAt: new Date().toISOString(),
	});
	const ctx = await context(dir);
	const payload = {
		seedUsdc: 10000,
		defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: 10000 },
		experiment: enrollment(spec),
	};
	await save(join(dir, "provision-pending.json"), payload);
	const receipt = await request("/api/v1/poly/paper-account", ctx.key, payload);
	assert(
		receipt.kind === "paper" &&
			receipt.created === true &&
			receipt.trading_ready === true &&
			Number(receipt.seed_usdc) === 10000 &&
			verifyEnrollment(receipt.experiment, spec),
		"provision receipt uncertain",
	);
	await save(join(dir, "provision-receipt.json"), receipt);
	await enrolled(ctx);
	const retry = await request("/api/v1/poly/paper-account", ctx.key, payload);
	assert(
		retry.created === false &&
			retry.kind === "paper" &&
			Number(retry.seed_usdc) === 10000 &&
			retry.address === receipt.address &&
			verifyEnrollment(retry.experiment, spec),
		"idempotent retry drift",
	);
	await save(join(dir, "provision-retry.json"), retry);
	await enrolled(ctx);
	const rows = await controls(ctx);
	assert(rows.length === 0, "unexpected existing control");
	await command(dir, ctx, "configure", 0, spec.config);
	const configured = await controls(ctx);
	assert(
		configured.length === 1 &&
			configured[0].revision === 1 &&
			configured[0].desiredEnabled === false &&
			same(configured[0].effectiveConfig, spec.config),
		"configured control mismatch",
	);
	if (configured[0].stopStatus !== "confirmed")
		await command(dir, ctx, "disable", 1);
	console.log(
		`${spec.alias}: enrolled and configure submitted; verify stopped observation before start`,
	);
}
async function book(token, condition) {
	const url = new URL("https://clob.polymarket.com/book");
	url.searchParams.set("token_id", token);
	const response = await fetch(url, {
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	assert(response.ok, "public book unavailable");
	const data = await response.json();
	const time = Number(data.timestamp);
	const ms = time < 100000000000 ? time * 1000 : time;
	assert(
		data.asset_id === token &&
			data.market === condition &&
			Array.isArray(data.bids) &&
			data.bids.length > 0 &&
			Array.isArray(data.asks) &&
			data.asks.length > 0 &&
			Number.isFinite(ms) &&
			Date.now() - ms >= 0 &&
			Date.now() - ms < 30000,
		"public book identity or freshness mismatch",
	);
}
async function preflight(ctx) {
	await Promise.all(
		ctx.spec.tokenIds.map((token) =>
			book(token, ctx.spec.config.market.conditionId),
		),
	);
	const q = new URLSearchParams({ billing_account_id: ctx.owner.account });
	const [version, ready, portfolio, inventory] = await Promise.all([
		request("/version"),
		request("/readyz"),
		request(`/api/v1/poly/account/portfolio-snapshot?${q}`, ctx.key),
		enrolled(ctx),
	]);
	const receipt = await read(join(ctx.dir, "provision-receipt.json"));
	assert(
		version.buildSha === ctx.spec.buildSha &&
			ready.buildSha === ctx.spec.buildSha &&
			ready.status === "healthy",
		"build or readiness mismatch",
	);
	assert(
		portfolio.overview?.account_kind === "paper" &&
			portfolio.overview.connected === true &&
			portfolio.readiness?.trading_ready === true &&
			portfolio.overview.address?.toLowerCase() ===
				receipt.address?.toLowerCase() &&
			portfolio.overview.open_orders === 0,
		"paper account readiness unknown",
	);
	const rows = inventory.algorithms;
	assert(rows.length === 1, "control missing");
	const row = rows[0],
		obs = row.observation ?? {};
	assert(
		row.algorithmId === algorithm &&
			row.desiredEnabled === false &&
			row.stopStatus === "confirmed" &&
			row.configStatus === "available" &&
			same(row.effectiveConfig, ctx.spec.config) &&
			obs.status === "STOPPED" &&
			obs.observedRevision === row.revision &&
			obs.buildSha === ctx.spec.buildSha &&
			obs.leaderEpoch != null &&
			obs.availabilityReason === null,
		"configuration or leader observation mismatch",
	);
	return row;
}
async function stop(dir, ctx, forceFence = false) {
	const rows = await controls(ctx);
	assert(
		rows.length === 1 && rows[0].algorithmId === algorithm,
		"control missing",
	);
	const row = rows[0];
	if (
		!forceFence &&
		row.desiredEnabled === false &&
		row.stopStatus === "confirmed" &&
		row.observation?.observedRevision === row.revision &&
		row.observation?.status === "STOPPED"
	)
		return;
	await command(dir, ctx, "disable", row.revision);
}
export function reconcileEvidence(
	ctx,
	row,
	portfolio,
	attempts,
	pnl,
	log,
	start,
	end,
) {
	const stopped =
		row?.desiredEnabled === false &&
		row.stopStatus === "confirmed" &&
		row.observation?.observedRevision === row.revision &&
		row.observation?.status === "STOPPED";
	const base = {
		status: "incomplete",
		stopPolicy: ctx.spec.stopPolicy,
		stopped,
		reason: "missing or inconsistent evidence",
	};
	if (
		!stopped ||
		portfolio?.overview?.account_kind !== "paper" ||
		portfolio.overview.open_orders !== 0 ||
		portfolio.facts?.orders?.status !== "fresh" ||
		portfolio.facts.orders.complete !== true ||
		attempts?.billing_account_id !== ctx.owner.account ||
		attempts.mode !== "paper" ||
		attempts.outcome !== "all" ||
		attempts.since !== start ||
		attempts.until !== end ||
		attempts.completeness?.complete !== true ||
		attempts.completeness?.attempts_missing_ledger_row !== 0 ||
		attempts.next_cursor !== null ||
		attempts.truncated !== false ||
		!Array.isArray(attempts.attempts) ||
		pnl?.billing_account_id !== ctx.owner.account ||
		pnl.mode !== "paper" ||
		pnl.window_start !== start ||
		pnl.window_end !== end ||
		pnl.activity?.as_of_complete !== true ||
		pnl.activity?.execution_window_complete !== true ||
		!Array.isArray(log?.lines)
	)
		return base;
	const placed = attempts.attempts.filter(
		(x) => x.decision?.outcome === "placed",
	);
	const ids = placed.map((x) => x.executed?.order_id);
	if (
		ids.length === 0 ||
		new Set(ids).size !== ids.length ||
		ids.some((id) => typeof id !== "string") ||
		pnl.orders?.placed !== ids.length ||
		(ctx.spec.stopPolicy === "first_order" && ids.length !== 1)
	)
		return base;
	if (
		!placed.every(
			(x) =>
				x.mode === "paper" &&
				x.market_id?.includes(ctx.spec.config.market.conditionId) &&
				x.algorithm?.availability === "observed" &&
				x.algorithm.algorithm_version_id === ctx.spec.version &&
				x.algorithm.config_hash === ctx.spec.configDigest &&
				x.algorithm.input_snapshot_id &&
				Array.isArray(x.intended?.quotes) &&
				x.intended.quotes.some(
					(quote) =>
						ctx.spec.tokenIds.includes(quote.token_id) &&
						quote.side === "BUY" &&
						quote.size_usdc > 0,
				) &&
				x.executed?.availability === "observed" &&
				x.executed?.status === "canceled",
		)
	)
		return base;
	const events = log.lines.flatMap((x) => {
		try {
			const r = JSON.parse(x.line);
			return r.env === "preview" &&
				r.buildSha === ctx.spec.buildSha &&
				ids.includes(r.order_id)
				? [r]
				: [];
		} catch {
			return [];
		}
	});
	for (const id of ids) {
		const placements = events.filter(
			(x) => x.order_id === id && x.event?.endsWith(".place_order.complete"),
		);
		const cancellations = events.filter(
			(x) => x.order_id === id && x.event?.endsWith(".cancel_order.complete"),
		);
		const intent = placed.find((x) => x.executed.order_id === id)?.intended
			?.quotes;
		const receipt = placements[0];
		const matchingLeg =
			Array.isArray(intent) &&
			intent.some(
				(leg) =>
					ctx.spec.tokenIds.includes(leg.token_id) &&
					leg.token_id === receipt?.token_id &&
					leg.side === "BUY" &&
					leg.side === receipt?.side &&
					Number.isFinite(leg.limit_price) &&
					leg.limit_price === receipt?.limit_price &&
					Number.isFinite(leg.size_usdc) &&
					leg.size_usdc === receipt?.size_usdc,
			);
		if (
			!matchingLeg ||
			placements.length !== 1 ||
			cancellations.length !== 1 ||
			placements[0].status !== "open" ||
			placements[0].side !== "BUY" ||
			!(placements[0].size_usdc > 0 && placements[0].size_usdc <= 8) ||
			!placements[0].client_order_id ||
			placements[0].client_order_id !== cancellations[0].client_order_id
		)
			return base;
	}
	return {
		status: "incomplete",
		receiptStatus: "matched",
		stopPolicy: ctx.spec.stopPolicy,
		stopped: true,
		orders: ids.length,
		window: { start, end },
		ledgerAttempts: placed.map((x) => ({
			attemptId: x.attempt_id,
			decision: x.decision,
			intended: x.intended,
			algorithm: x.algorithm,
			executed: x.executed,
		})),
		venueReceipts: events,
		reason:
			"ledger and supplied venue receipts match; native book decision still requires independent verification",
	};
}
async function reconcile(dir, ctx, logFile) {
	let result = {
		status: "incomplete",
		stopPolicy: ctx.spec.stopPolicy,
		reason: "reconciliation unavailable",
	};
	try {
		let row;
		for (let i = 0; i < 3; i++) {
			const rows = await controls(ctx);
			row = rows.length === 1 ? rows[0] : null;
			if (
				row?.desiredEnabled === false &&
				row.stopStatus === "confirmed" &&
				row.observation?.observedRevision === row.revision &&
				row.observation?.status === "STOPPED"
			)
				break;
			if (i < 2)
				await new Promise((resolveWait) => setTimeout(resolveWait, 2000));
		}
		const started = await read(join(dir, "run-started.json"));
		const start = started.at,
			end = new Date().toISOString();
		const account = new URLSearchParams({
			billing_account_id: ctx.owner.account,
		});
		const query = new URLSearchParams({
			billing_account_id: ctx.owner.account,
			algorithm_id: algorithm,
			mode: "paper",
			outcome: "all",
			since: start,
			until: end,
			limit: "200",
		});
		const pnlQuery = new URLSearchParams({
			billing_account_id: ctx.owner.account,
			algorithm_id: algorithm,
			mode: "paper",
			window_start: start,
			window_end: end,
		});
		const [portfolio, attempts, pnl] = await Promise.all([
			request(`/api/v1/poly/account/portfolio-snapshot?${account}`, ctx.key),
			request(`/api/v1/poly/account/recent-attempts?${query}`, ctx.key),
			request(`/api/v1/poly/account/algorithm-net-pnl?${pnlQuery}`, ctx.key),
		]);
		let log = null;
		if (logFile) {
			const info = await stat(logFile);
			assert(info.size <= 2 * 1024 * 1024, "venue log exceeds 2 MiB");
			log = await read(logFile);
		}
		result = reconcileEvidence(
			ctx,
			row,
			portfolio,
			attempts,
			pnl,
			log,
			start,
			end,
		);
	} catch {
		/* Persist a conservative result without leaking credentials or account details. */
	}
	await save(join(dir, `reconciliation-${randomUUID()}.json`), {
		...result,
		at: new Date().toISOString(),
	});
	console.log(`${result.status}: ${result.reason}`);
	return result;
}
async function main() {
	if (process.argv[2] === "--help" || process.argv[2] === "-h") {
		console.log(`Preview paper experiments: https://poly.cognidao.org/knowledge/preview-paper-experiments
Copy scripts/quant/paper-example.json into a private mode-0700 directory and replace the example values. Use a reviewed preview build with containment. Verify capacity, paper-sidecar readiness, post-only rejection, and exact token identity before start.

node scripts/quant/paper-runner.mjs make-spec <private-root> <draft.json> > <pinned.json>
node scripts/quant/paper-runner.mjs enroll <private-root> <pinned.json>
node scripts/quant/paper-runner.mjs start <private-root> <alias>
node scripts/quant/paper-runner.mjs stop <private-root> <alias>
node scripts/quant/paper-runner.mjs reconcile <private-root> <alias> [venue-log.json]
node scripts/quant/paper-runner.mjs retire <private-root> <alias>
node scripts/quant/paper-runner.mjs publish <private-root> <alias> [publication-alias]
node scripts/quant/paper-runner.mjs unpublish <private-root> <alias> --confirm
node scripts/quant/paper-experiments.mjs list-root <private-root>

Keep the owner credential private. An experiment/arm reservation is permanent, including after uncertain registration; never retry with another alias. A run never resumes after interruption. Independently reconcile owned venue orders and ledger receipts before retire: a confirmed control stop does not prove cancellation. Retry retire with the same alias after an uncertain response.`);
		return;
	}
	const [action, rootArg, arg] = process.argv.slice(2),
		root = resolve(rootArg ?? ".");
	assert(
		[
			"enroll",
			"start",
			"stop",
			"reconcile",
			"retire",
			"make-spec",
			"publish",
			"unpublish",
		].includes(action) &&
			rootArg &&
			arg,
		"Usage: node scripts/quant/paper-runner.mjs enroll <private-root> <spec.json> | <start|stop|reconcile|retire> <private-root> <alias>",
	);
	if (action === "make-spec") {
		const spec = await read(arg);
		assert(Number.isFinite(Date.parse(spec.stopAt)), "invalid stop deadline");
		spec.stopAt = new Date(spec.stopAt).toISOString();
		spec.configDigest = digest(spec.config.config);
		spec.version = digest({
			algorithm_id: algorithm,
			implementation_revision: spec.buildSha,
			code_version: "market-maker/two-sided-v1",
			input_contract_version: "market-maker-facts-v2",
			config_schema_version: "market-maker-config-v5",
			config_hash: spec.configDigest,
		});
		validate(spec);
		console.log(JSON.stringify(spec, null, 2));
		return;
	}
	if (action === "enroll") return enroll(root, arg);
	assert(/^[a-zA-Z0-9_-]{1,60}$/.test(arg), "invalid alias");
	if (action === "publish" || action === "unpublish")
		return publication(join(root, arg), action, process.argv[5]);
	const dir = join(root, arg),
		ctx = { ...(await context(dir)), dir };
	if (action === "stop") {
		try {
			await stop(dir, ctx);
		} finally {
			await reconcile(dir, ctx, process.argv[5]);
		}
		return;
	}
	if (action === "retire") return retire(dir, ctx);
	if (action === "reconcile") {
		await reconcile(dir, ctx, process.argv[5]);
		return;
	}

	validate(ctx.spec);
	const row = await preflight(ctx);
	// A marker before enable makes every ambiguous attempt non-restartable.
	await save(join(dir, "run-started.json"), {
		at: new Date().toISOString(),
		revision: row.revision,
	});
	let interrupted = false,
		enableAccepted = false;
	const interrupt = () => {
		interrupted = true;
	};
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	try {
		const enabled = await command(dir, ctx, "enable", row.revision);
		enableAccepted = true;
		const observeBy = Date.now() + 30000;
		while (!interrupted && Date.now() < Date.parse(ctx.spec.stopAt)) {
			await new Promise((resolveWait) =>
				setTimeout(
					resolveWait,
					Math.min(5000, Math.max(0, Date.parse(ctx.spec.stopAt) - Date.now())),
				),
			);
			const rows = await controls(ctx),
				current = rows[0];
			if (
				current?.desiredEnabled !== true ||
				current.observation?.buildSha !== ctx.spec.buildSha ||
				current.revision !== enabled.revision ||
				(Date.now() >= observeBy &&
					(current.observation?.observedRevision !== current.revision ||
						Date.parse(current.observation?.freshUntil) < Date.now() ||
						!Number.isFinite(Date.parse(current.observation?.freshUntil))))
			)
				break;
			await enrolled(ctx);
		}
	} finally {
		try {
			await stop(dir, ctx, !enableAccepted);
		} finally {
			await reconcile(dir, ctx);
		}
	}
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
	main().catch((e) => {
		console.error(e.message);
		process.exitCode = 1;
	});
