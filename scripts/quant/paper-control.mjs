// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** A single owner control command. Uncertain writes remain in the private journal. */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const origin = "https://poly-preview.cognidao.org";
const algorithm = "poly.market-maker.two-sided";
async function request(path, key, body) {
	const response = await fetch(new URL(path, origin), {
		method: body ? "POST" : "GET",
		headers: {
			Authorization: `Bearer ${key}`,
			...(body ? { "Content-Type": "application/json" } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}
async function main() {
	const [action, inventoryFile, alias, journalDir] = process.argv.slice(2);
	if (
		!["start", "stop"].includes(action) ||
		!inventoryFile ||
		!alias ||
		!journalDir
	)
		throw new Error(
			"Usage: node scripts/quant/paper-control.mjs <start|stop> <inventory.json> <alias> <new-private-journal-directory>",
		);
	const entries = JSON.parse(await readFile(inventoryFile, "utf8"));
	if (!Array.isArray(entries)) throw new Error("invalid inventory");
	const matching = entries.filter((e) => e.alias === alias);
	if (
		matching.length !== 1 ||
		typeof matching[0].account !== "string" ||
		!/^[A-Z][A-Z0-9_]*$/.test(matching[0].keyEnv)
	)
		throw new Error("invalid or duplicate alias");
	const entry = matching[0],
		key = process.env[entry.keyEnv];
	if (!key) throw new Error("missing owner credential");
	// No control writer is armed until server-side containment has a verifiable contract.
	if (action === "start")
		throw new Error(
			"start unavailable: server containment has not been proven",
		);
	const account = new URLSearchParams({ billing_account_id: entry.account });
	const portfolio = await request(
		`/api/v1/poly/account/portfolio-snapshot?${account}`,
		key,
	);
	if (portfolio.overview?.account_kind !== "paper")
		throw new Error("paper venue unproven");
	const control = await request(
		`/api/v1/poly/account/algorithms?${account}`,
		key,
	);
	if (
		control.environment !== "preview" ||
		control.billing_account_id !== entry.account ||
		control.complete !== true ||
		!Array.isArray(control.algorithms) ||
		control.algorithms.length !== 1
	)
		throw new Error("control scope unknown");
	const row = control.algorithms[0];
	if (
		row.algorithmId !== algorithm ||
		!Number.isSafeInteger(row.revision) ||
		row.revision < 0
	)
		throw new Error("control identity unknown");
	if (
		row.desiredEnabled === false &&
		row.stopStatus === "confirmed" &&
		row.observation?.status === "STOPPED" &&
		row.observation?.observedRevision === row.revision
	) {
		console.log(
			"Control reports STOPPED; reconcile owned venue orders separately",
		);
		return;
	}
	const body = {
		billing_account_id: entry.account,
		algorithm_id: algorithm,
		action: "disable",
		expected_revision: row.revision,
		idempotency_key: `paper-stop-${randomUUID()}`,
	};
	// mkdir is exclusive: an interrupted operation cannot be silently retried.
	await mkdir(resolve(journalDir), { mode: 0o700 });
	await writeFile(resolve(journalDir, "pending.json"), JSON.stringify(body), {
		mode: 0o600,
		flag: "wx",
	});
	const response = await request("/api/v1/poly/account/algorithms", key, body);
	await writeFile(
		resolve(journalDir, "response.json"),
		JSON.stringify(response),
		{ mode: 0o600, flag: "wx" },
	);
	console.log(
		"Disable submitted; reconcile control revision and owned venue orders before calling it stopped.",
	);
}
main().catch((e) => {
	console.error(e.message);
	process.exitCode = 1;
});
