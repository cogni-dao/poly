// Preview paper arm host tool (ranked_universe continuous arms). Private store: .context/tmp/arms/<alias>/ (0700).
// Usage:
//   node arm.mjs provision <alias> <experimentId> <arm> <stopAtISO>
//   node arm.mjs configure <alias> <config.json>
//   node arm.mjs enable <alias>
//   node arm.mjs disable <alias>
//   node arm.mjs read <alias>
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const origin = "https://poly-preview.cognidao.org";
const algorithm = "poly.market-maker.two-sided";
const root = dirname(fileURLToPath(import.meta.url));
const save = (p, d) => writeFile(p, JSON.stringify(d, null, 2), { mode: 0o600, flag: "wx" });
const read = async (p) => JSON.parse(await readFile(p, "utf8"));

async function request(path, key, body) {
	const r = await fetch(new URL(path, origin), {
		method: body === undefined ? "GET" : "POST",
		headers: {
			...(key ? { Authorization: `Bearer ${key}` } : {}),
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		redirect: "error",
		signal: AbortSignal.timeout(30000),
	});
	const text = await r.text();
	let json;
	try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
	if (!r.ok) throw new Error(`${path.split("?")[0]} HTTP ${r.status} ${JSON.stringify(json).slice(0, 400)}`);
	return json;
}

async function ctx(alias) {
	const dir = join(root, alias);
	const owner = await read(join(dir, "owner.json"));
	const key = (await readFile(join(dir, "credential"), "utf8")).trim();
	return { dir, owner, key };
}

async function inventory(c) {
	const q = new URLSearchParams({ billing_account_id: c.owner.account });
	return request(`/api/v1/poly/account/algorithms?${q}`, c.key);
}

async function command(c, action, extra = {}) {
	const inv = await inventory(c);
	const row = inv.algorithms.find((a) => a.algorithmId === algorithm);
	const revision = row ? row.revision : 0;
	const body = {
		billing_account_id: c.owner.account,
		algorithm_id: algorithm,
		action,
		expected_revision: revision,
		idempotency_key: `arm-${action}-${randomUUID()}`,
		...extra,
	};
	await save(join(c.dir, `${action}-${revision}-pending.json`), body);
	const res = await request("/api/v1/poly/account/algorithms", c.key, body);
	await save(join(c.dir, `${action}-${revision}-response.json`), res);
	return res;
}

const [cmd, alias, ...rest] = process.argv.slice(2);
if (cmd === "provision") {
	const [experimentId, arm, stopAt] = rest;
	const plain = experimentId === "none";
	const dir = join(root, alias);
	await mkdir(dir, { mode: 0o700 });
	await save(join(dir, "registration-pending.json"), { at: new Date().toISOString() });
	const reg = await request("/api/v1/agent/register", null, { name: `poly-paper-${alias}-${randomUUID()}` });
	if (typeof reg.apiKey !== "string" || typeof reg.billingAccountId !== "string") throw new Error("registration uncertain; alias quarantined");
	await writeFile(join(dir, "credential"), reg.apiKey, { mode: 0o600, flag: "wx" });
	await save(join(dir, "owner.json"), { owner: reg.userId, account: reg.billingAccountId, createdAt: new Date().toISOString() });
	const c = await ctx(alias);
	const payload = {
		seedUsdc: 10000,
		defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: 10000 },
		...(plain ? {} : { experiment: { experimentId, arm, stopPolicy: "continuous", stopAt: new Date(stopAt).toISOString() } }),
	};
	if (plain) payload.defaultGrant = { perOrderUsdcCap: 8, dailyUsdcCap: Number(arm) };
	await save(join(dir, "provision-pending.json"), payload);
	const receipt = await request("/api/v1/poly/paper-account", c.key, payload);
	await save(join(dir, "provision-receipt.json"), receipt);
	const inv = await inventory(c);
	console.log(JSON.stringify({ alias, billing_account_id: c.owner.account, kind: receipt.kind, created: receipt.created, trading_ready: receipt.trading_ready, seed: receipt.seed_usdc, experiment: inv.experiment }, null, 1));
} else if (cmd === "configure") {
	const c = await ctx(alias);
	const config = await read(rest[0]);
	const res = await command(c, "configure", { config });
	console.log(JSON.stringify({ alias, revision: res.revision, configStatus: res.configStatus ?? res.status }, null, 1));
} else if (cmd === "enable" || cmd === "disable") {
	const c = await ctx(alias);
	const res = await command(c, cmd);
	console.log(JSON.stringify({ alias, action: cmd, revision: res.revision }, null, 1));
} else if (cmd === "read") {
	const c = await ctx(alias);
	const inv = await inventory(c);
	const row = inv.algorithms.find((a) => a.algorithmId === algorithm);
	console.log(JSON.stringify({ alias, billing_account_id: c.owner.account, experiment: inv.experiment, row: row && { revision: row.revision, desiredEnabled: row.desiredEnabled, configStatus: row.configStatus, band: row.effectiveConfig?.config?.takerHedgeBandShares, engineVersion: row.effectiveConfig?.config?.engineVersion, observation: row.observation && { status: row.observation.status, buildSha: row.observation.buildSha, counts: row.observation.slate?.counts } } }, null, 1));
} else {
	throw new Error("unknown command");
}
