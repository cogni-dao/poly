// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import assert from "node:assert/strict";
import { summarize } from "./paper-experiments.mjs";

const start = "2026-12-16T00:00:00.000Z",
	end = "2026-12-17T00:00:00.000Z";
const entry = {
	alias: "fresh",
	stopPolicy: "first_order",
	account: "account",
	version: "v1",
	config: "config",
	assignmentIds: ["one"],
	createdAt: "2026-12-16T01:00:00.000Z",
};
const pnl = {
	billing_account_id: "account",
	algorithm_id: "poly.market-maker.two-sided",
	mode: "paper",
	window_start: start,
	window_end: end,
	lookback_start: start,
	read_at: end,
	outcomes_as_of: null,
	modes: [],
	lineage: {
		complete: false,
		assignment_ids: [],
		algorithm_version_id: null,
		config_hash: null,
	},
	activity: {
		as_of_complete: true,
		execution_window_complete: true,
		filled_orders: 0,
		open_positions_complete: true,
		open_positions: 0,
	},
	settled: {
		lookback_complete: true,
		unknown_fee_fills: 0,
		fill_size_unknown: 0,
		net_short_tokens: 0,
		outcome_conflicts: 0,
		lookback_truncated: 0,
		fills: 0,
		markets: 0,
		net_pnl_usdc: null,
	},
	open: { markets: 0, cost_usdc: 0 },
};
const controls = {
	environment: "preview",
	billing_account_id: "account",
	complete: true,
	algorithms: [
		{
			algorithmId: "poly.market-maker.two-sided",
			revision: 1,
			desiredEnabled: false,
			stopStatus: "confirmed",
			observation: {
				observedRevision: 1,
				observedAt: end,
				status: "STOPPED",
				availabilityReason: null,
				freshUntil: null,
			},
		},
	],
};
assert.match(
	summarize(entry, pnl, controls, start, end),
	/0 USDC trading \(no settled sample\).*fills 0.*STOPPED/,
);
assert.match(
	summarize(
		entry,
		pnl,
		{
			...controls,
			algorithms: [
				{
					...controls.algorithms[0],
					desiredEnabled: true,
					stopStatus: null,
					observation: {
						observedRevision: 1,
						status: "ENABLED",
						freshUntil: end,
						availabilityReason: "future_timestamp",
					},
				},
			],
		},
		start,
		end,
	),
	/0 USDC trading \(no settled sample\).*fills 0.*\| unknown \|/,
);
assert.match(
	summarize(
		entry,
		{ ...pnl, activity: { ...pnl.activity, open_positions_complete: false } },
		controls,
		start,
		end,
	),
	/unknown \(no settled sample\)/,
);
assert.match(
	summarize(
		entry,
		{ ...pnl, settled: { ...pnl.settled, lookback_complete: false } },
		controls,
		start,
		end,
	),
	/P&L unknown/,
);
assert.match(
	summarize(
		entry,
		{ ...pnl, billing_account_id: "other" },
		controls,
		start,
		end,
	),
	/P&L unknown \| fills unknown/,
);
assert.match(
	summarize(entry, pnl, { ...controls, complete: false }, start, end),
	/\| unknown \|/,
);
assert.match(
	summarize(
		entry,
		{
			...pnl,
			activity: { ...pnl.activity, filled_orders: 1 },
			lineage: {
				complete: true,
				algorithm_version_id: "v1",
				config_hash: "config",
				assignment_ids: ["one"],
			},
			settled: { ...pnl.settled, markets: 1, net_pnl_usdc: -2 },
		},
		controls,
		start,
		end,
	),
	/-2 USDC settled/,
);

assert.match(
	summarize(
		entry,
		{
			...pnl,
			lineage: {
				complete: false,
				assignment_ids: ["other"],
				algorithm_version_id: "wrong",
				config_hash: "wrong",
			},
		},
		controls,
		start,
		end,
	),
	/unknown \(no settled sample\)/,
);

assert.match(summarize(entry, pnl, controls, start, end), /policy first_order/);
assert.match(
	summarize({ ...entry, stopPolicy: "continuous" }, pnl, controls, start, end),
	/policy continuous/,
);

// The owner export contains only allowlisted review facts, never reusable authority.
import { test } from "node:test";
import { exportReview, redactedReview } from "./paper-experiments.mjs";

const version = `sha256:${"a".repeat(64)}`;
const config = `sha256:${"b".repeat(64)}`;
const controlConfig = {
	market: { kind: "condition", conditionId: "PRIVATE_CONDITION" },
	maxMarkets: 1,
	config: {
		pairSum: 0.96,
		levels: 1,
		sizeShares: 10,
		maxSpreadCents: 10,
		inventoryCapShares: 10,
		marketCapUsd: 60,
		realizedLegCap: false,
		engineVersion: "v1",
	},
	risk: { nightLossStopUsd: 50, lossBudgetUsd: 100, maxOpenCostUsd: 120 },
};
const buildSha = "c".repeat(40);
const reviewEntry = {
	...entry,
	controlConfig,
	buildSha,
	version,
	config,
	stopPolicy: "continuous",
	experimentId: "PRIVATE_EXPERIMENT",
	arm: "PRIVATE_ARM",
	stopAt: "2026-12-17T01:00:00.000Z",
};
const reviewPnl = {
	...pnl,
	modes: ["paper"],
	lineage: {
		complete: true,
		assignment_ids: ["one"],
		algorithm_version_id: version,
		config_hash: config,
	},
	activity: {
		...pnl.activity,
		placed_orders: 4,
		filled_orders: 2,
		filled_markets: 1,
		open_positions: 1,
		open_cost_complete: true,
	},
	settled: {
		...pnl.settled,
		markets: 1,
		fills: 2,
		net_pnl_usdc: -2,
		buy_cost_usdc: 5,
		sell_proceeds_usdc: 0,
		settlement_usdc: 3,
		fees_usdc: 0,
	},
	open: { markets: 1, cost_usdc: 2 },
};
const reviewControl = {
	...controls,
	evaluatedAt: end,
	experiment: {
		experimentId: reviewEntry.experimentId,
		arm: reviewEntry.arm,
		stopPolicy: reviewEntry.stopPolicy,
		stopAt: reviewEntry.stopAt,
		retiredAt: null,
	},
	algorithms: [
		{
			...controls.algorithms[0],
			assignmentId: "market-maker:preview",
			configStatus: "available",
			effectiveConfig: controlConfig,
			observation: {
				...controls.algorithms[0].observation,
				buildSha,
				leaderEpoch: 17,
			},
		},
	],
};
const review = (p = reviewPnl, c = reviewControl, e = reviewEntry) =>
	redactedReview(e, p, c, start, end);

test("exports source economics, activity and control facts without recalculation", () => {
	const r = review();
	assert.equal(r.algorithmVersion, version);
	assert.equal(r.configDigest, config);
	assert.deepEqual(r.evidence, {
		enrollment: "matched",
		lineage: "matched",
		window: "matched",
		reasons: [],
		diagnostics: {
			unknownFeeFills: 0,
			unknownFillSizes: 0,
			outcomeConflicts: 0,
			lookbackComplete: true,
		},
	});
	assert.equal(r.readiness.status, "STOPPED");
	assert.equal(r.readiness.deadlineExpired, false);
	assert.deepEqual(r.activity, {
		placedOrders: 4,
		filledOrders: 2,
		filledMarkets: 1,
	});
	assert.deepEqual(r.open, { markets: 1, costUsdc: 2, positions: 1 });
	assert.deepEqual(r.settled, {
		markets: 1,
		fills: 2,
		buyCostUsdc: 5,
		sellProceedsUsdc: 0,
		settlementUsdc: 3,
		feesUsdc: 0,
		netPnlUsdc: -2,
	});
});

test("does not export private names, identifiers, paths, credentials or arbitrary response fields", () => {
	const secret = "PRIVATE_SENTINEL";
	const e = {
		...reviewEntry,
		alias: secret,
		account: secret,
		keyFile: `/private/${secret}`,
		keyEnv: secret,
		arm: secret,
		experimentId: secret,
		assignmentIds: [secret],
	};
	const r = redactedReview(
		e,
		{
			...reviewPnl,
			billing_account_id: secret,
			debug: secret,
			lineage: { ...reviewPnl.lineage, assignment_ids: [secret] },
		},
		{
			...reviewControl,
			billing_account_id: secret,
			debug: secret,
			experiment: {
				...reviewControl.experiment,
				arm: secret,
				experimentId: secret,
			},
			algorithms: [
				{
					...reviewControl.algorithms[0],
					assignmentId: secret,
					effectiveConfig: { secret },
					observation: {
						...controls.algorithms[0].observation,
						buildSha: secret,
					},
				},
			],
		},
		start,
		end,
	);
	assert.doesNotMatch(
		JSON.stringify(r),
		/PRIVATE_SENTINEL|\/private\/|billing_account|assignmentId|effectiveConfig|buildSha/,
	);
	assert.equal(r.armRef, "arm-001");
	assert.equal(r.settled.netPnlUsdc, -2);
	assert.equal(
		review(reviewPnl, reviewControl, { ...e, version: secret })
			.algorithmVersion,
		null,
	);
});

test("foreign account, live or mixed mode, mismatched window and stale read fail closed", () => {
	for (const patch of [
		{ billing_account_id: "foreign" },
		{ mode: "live" },
		{ modes: ["paper", "live"] },
		{ window_start: end },
		{ read_at: start },
	]) {
		const r = review({ ...reviewPnl, ...patch });
		assert.equal(r.activity.filledOrders, null);
		assert.equal(r.settled.netPnlUsdc, null);
		assert.equal(r.open.costUsdc, null);
		assert.ok(r.evidence.reasons.includes("paper_window_scope_unproven"));
	}
});

test("missing fee basis, truncated history and revised outcomes never become zero P&L", () => {
	for (const patch of [
		{ settled: { ...reviewPnl.settled, unknown_fee_fills: 1 } },
		{ settled: { ...reviewPnl.settled, lookback_complete: false } },
		{ outcomes_as_of: "2026-12-17T00:00:01.000Z" },
	]) {
		const r = review({ ...reviewPnl, ...patch });
		assert.equal(r.settled.netPnlUsdc, null);
		assert.ok(r.evidence.reasons.includes("economics_incomplete"));
		assert.equal(r.activity.filledOrders, 2);
	}
});

test("lineage drift, enrollment drift, incomplete activity and unknown costs stay explicit", () => {
	const wrongLineage = review({
		...reviewPnl,
		lineage: { ...reviewPnl.lineage, config_hash: "wrong" },
	});
	assert.equal(wrongLineage.activity.filledOrders, null);
	assert.equal(wrongLineage.settled.netPnlUsdc, null);
	assert.equal(wrongLineage.evidence.lineage, "unknown");
	const wrongEnrollment = review(reviewPnl, {
		...reviewControl,
		experiment: { ...reviewControl.experiment, arm: "wrong" },
	});
	assert.equal(wrongEnrollment.readiness.status, null);
	assert.equal(wrongEnrollment.settled.netPnlUsdc, null);
	const incomplete = review({
		...reviewPnl,
		activity: { ...reviewPnl.activity, execution_window_complete: false },
	});
	assert.equal(incomplete.activity.placedOrders, null);
	assert.equal(incomplete.open.costUsdc, null);
	const costs = review({
		...reviewPnl,
		activity: { ...reviewPnl.activity, open_cost_complete: false },
	});
	assert.equal(costs.open.costUsdc, null);
	assert.equal(costs.activity.placedOrders, 4);
});

test("no settled sample is unknown even when a complete empty account reads zero activity", () => {
	const r = review(pnl);
	assert.equal(r.evidence.lineage, "empty");
	assert.equal(r.activity.filledOrders, 0);
	assert.equal(r.settled.netPnlUsdc, null);
	assert.equal(r.settled.markets, null);
	assert.ok(r.evidence.reasons.includes("no_settled_sample"));
});

test("unavailable, stale, future and revision-mismatched control never claims readiness", () => {
	for (const patch of [
		{ availabilityReason: "stale" },
		{ observedRevision: 2 },
		{ observedAt: "2099-01-01T00:00:00.000Z" },
		{ status: "SECRET_STATUS" },
	]) {
		const c = {
			...reviewControl,
			algorithms: [
				{
					...reviewControl.algorithms[0],
					observation: {
						...reviewControl.algorithms[0].observation,
						...patch,
					},
				},
			],
		};
		assert.equal(review(reviewPnl, c).readiness.status, null);
	}
	assert.equal(
		review(reviewPnl, { ...reviewControl, environment: "production" }).readiness
			.status,
		null,
	);
	const r = review(
		reviewPnl,
		{
			...reviewControl,
			experiment: {
				...reviewControl.experiment,
				stopAt: start,
				retiredAt: end,
			},
		},
		{ ...reviewEntry, stopAt: start },
	);
	assert.equal(r.readiness.deadlineExpired, true);
	assert.equal(r.readiness.retired, true);
});

test("owner export uses only bounded authenticated preview GETs and export-local arm references", async () => {
	const oldFetch = globalThis.fetch;
	const env = "POLY_EXPORT_TEST_KEY";
	const oldKey = process.env[env];
	process.env[env] = "PRIVATE_OWNER_KEY";
	const calls = [];
	globalThis.fetch = async (url, options) => {
		calls.push({ url, options });
		const u = new URL(url);
		assert.equal(u.origin, "https://poly-preview.cognidao.org");
		assert.equal(options.method ?? "GET", "GET");
		assert.equal(options.body, undefined);
		assert.equal(options.headers.Authorization, "Bearer PRIVATE_OWNER_KEY");
		assert.equal(options.redirect, "error");
		const account = u.searchParams.get("billing_account_id");
		if (u.pathname.endsWith("algorithm-net-pnl")) {
			assert.equal(u.searchParams.get("mode"), "paper");
			return Response.json({ ...reviewPnl, billing_account_id: account });
		}
		return Response.json({ ...reviewControl, billing_account_id: account });
	};
	try {
		const r = await exportReview(
			[
				{ ...reviewEntry, keyEnv: env },
				{
					...reviewEntry,
					alias: "second",
					account: "second-account",
					keyEnv: env,
				},
			],
			new Date(end),
		);
		assert.equal(calls.length, 4);
		assert.equal(r.authority, "untrusted_for_automated_effects");
		assert.equal(r.paperFidelity, "unproven");
		assert.equal(r.mode, "paper");
		assert.equal(r.correlationScope, "this_export_only");
		assert.deepEqual(
			r.arms.map((arm) => arm.armRef),
			["arm-001", "arm-002"],
		);
		assert.doesNotMatch(
			JSON.stringify(r),
			/PRIVATE_OWNER_KEY|PRIVATE_ARM|second-account|PRIVATE_EXPERIMENT/,
		);
		await assert.rejects(
			exportReview(Array.from({ length: 21 }, () => reviewEntry)),
			/20 entries/,
		);
		assert.equal(calls.length, 4);
	} finally {
		globalThis.fetch = oldFetch;
		if (oldKey === undefined) delete process.env[env];
		else process.env[env] = oldKey;
	}
});

test("failed and oversized owner responses yield redacted unknowns without error content", async () => {
	const oldFetch = globalThis.fetch;
	const env = "POLY_EXPORT_TEST_KEY";
	const oldKey = process.env[env];
	process.env[env] = "PRIVATE_OWNER_KEY";
	try {
		for (const response of [
			() => {
				throw new Error("PRIVATE_ERROR");
			},
			() => new Response("PRIVATE_BODY", { status: 403 }),
			() => new Response("x".repeat(262145)),
		]) {
			globalThis.fetch = async () => response();
			const r = await exportReview(
				[{ ...reviewEntry, keyEnv: env }],
				new Date(end),
			);
			assert.equal(r.arms[0].settled.netPnlUsdc, null);
			assert.ok(r.arms[0].evidence.reasons.includes("owner_read_unavailable"));
			assert.doesNotMatch(
				JSON.stringify(r),
				/PRIVATE_ERROR|PRIVATE_BODY|PRIVATE_OWNER_KEY/,
			);
		}
	} finally {
		globalThis.fetch = oldFetch;
		if (oldKey === undefined) delete process.env[env];
		else process.env[env] = oldKey;
	}
});

test("export-root emits one JSON report and redacts incomplete inventory and CLI failures", async () => {
	const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
	const { execFileSync } = await import("node:child_process");
	const { fileURLToPath } = await import("node:url");
	const { resolve } = await import("node:path");
	const temporaryRoot = await mkdtemp(
		fileURLToPath(
			new URL("../../.context/tmp/paper-export-test-", import.meta.url),
		),
	);
	const cli = fileURLToPath(
		new URL("./paper-experiments.mjs", import.meta.url),
	);
	try {
		const complete = resolve(temporaryRoot, "PRIVATE_DIRECTORY");
		await mkdir(complete);
		await mkdir(resolve(temporaryRoot, "PRIVATE_INCOMPLETE"));
		await writeFile(
			resolve(complete, "spec.json"),
			JSON.stringify({
				alias: "PRIVATE_ALIAS",
				experimentId: "PRIVATE_EXPERIMENT",
				arm: "PRIVATE_ARM",
				stopAt: end,
				stopPolicy: "continuous",
				version,
				configDigest: config,
			}),
		);
		await writeFile(
			resolve(complete, "owner.json"),
			JSON.stringify({
				account: "PRIVATE_ACCOUNT",
				credentialRef: resolve(temporaryRoot, "PRIVATE_MISSING_KEY"),
				createdAt: start,
			}),
		);
		const output = execFileSync(
			process.execPath,
			[cli, "export-root", temporaryRoot],
			{ encoding: "utf8", maxBuffer: 65536 },
		);
		const report = JSON.parse(output);
		assert.equal(output.trim().split("\n").length, 1);
		assert.equal(report.arms.length, 1);
		assert.equal(report.inventory.incompleteEntries, 1);
		assert.equal(report.inventory.more, false);
		assert.equal(report.arms[0].activity.filledOrders, null);
		assert.doesNotMatch(
			output,
			/PRIVATE_|paper-export-test|credentialRef|owner\.json/,
		);
		assert.throws(
			() =>
				execFileSync(
					process.execPath,
					[cli, "export-root", resolve(temporaryRoot, "PRIVATE_MISSING_ROOT")],
					{ encoding: "utf8", stdio: "pipe" },
				),
			(error) => {
				assert.equal(error.stderr.trim(), "paper review export failed");
				assert.equal(error.stdout, "");
				return true;
			},
		);
	} finally {
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});

test("matches producer controller identity separately from ledger lineage and checks exact control/build pins", async () => {
	const { readFile } = await import("node:fs/promises");
	const { digest, validate: validateRunnerSpec } = await import(
		"./paper-runner.mjs"
	);
	const spec = JSON.parse(
		await readFile(new URL("./paper-example.json", import.meta.url), "utf8"),
	);
	Object.assign(spec, {
		buildSha,
		stopAt: reviewEntry.stopAt,
		tokenIds: ["PRIVATE_TOKEN_A", "PRIVATE_TOKEN_B"],
	});
	spec.configDigest = digest(spec.config.config);
	spec.version = digest({
		algorithm_id: "poly.market-maker.two-sided",
		implementation_revision: buildSha,
		code_version: "market-maker/two-sided-v1",
		input_contract_version: "market-maker-facts-v2",
		config_schema_version: "market-maker-config-v5",
		config_hash: spec.configDigest,
	});
	validateRunnerSpec(spec, false);
	const ledgerId = `market-maker:preview:r7:${spec.config.market.conditionId}`;
	const producerEntry = {
		...reviewEntry,
		controlConfig: spec.config,
		buildSha,
		version: spec.version,
		config: spec.configDigest,
		assignmentIds: [ledgerId],
	};
	const producerPnl = {
		...reviewPnl,
		read_at: "2026-12-17T00:00:00.005Z",
		lineage: {
			complete: true,
			assignment_ids: [ledgerId],
			algorithm_version_id: spec.version,
			config_hash: spec.configDigest,
		},
	};
	const producerControl = {
		...reviewControl,
		evaluatedAt: "2026-12-17T00:00:00.100Z",
		algorithms: [
			{
				assignmentId: "market-maker:preview",
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				revision: 7,
				configStatus: "available",
				effectiveConfig: spec.config,
				riskStartMs: Date.parse(start),
				stopStatus: null,
				stopObservedAt: "2026-12-17T00:00:00.050Z",
				observation: {
					observedRevision: 7,
					leaderEpoch: 17,
					buildSha,
					status: "ENABLED",
					observedAt: "2026-12-17T00:00:00.050Z",
					freshUntil: "2026-12-17T00:00:30.050Z",
					availabilityReason: null,
					slate: null,
				},
			},
		],
	};
	const result = () =>
		redactedReview(producerEntry, producerPnl, producerControl, start, end);
	assert.equal(result().readiness.status, "ENABLED");
	assert.equal(result().readiness.observedAt, "2026-12-17T00:00:00.050Z");
	assert.equal(result().evidence.lineage, "matched");
	assert.equal(result().activity.placedOrders, 4);
	assert.equal(result().settled.netPnlUsdc, -2);
	assert.doesNotMatch(
		JSON.stringify(result()),
		/PRIVATE_|CONDITION_ID|market-maker:preview|leaderEpoch|buildSha/,
	);
	const row = producerControl.algorithms[0];
	for (const patch of [
		{ assignmentId: "market-maker:production" },
		{
			effectiveConfig: {
				...spec.config,
				risk: { ...spec.config.risk, maxOpenCostUsd: 999 },
			},
		},
		{
			effectiveConfig: {
				...spec.config,
				config: { ...spec.config.config, pairSum: 0.99 },
			},
		},
		{ observation: { ...row.observation, buildSha: "d".repeat(40) } },
		{ observation: { ...row.observation, leaderEpoch: null } },
		{ observation: { ...row.observation, observedRevision: 6 } },
		{
			observation: {
				...row.observation,
				freshUntil: "2026-12-17T00:00:00.099Z",
			},
		},
		{
			observation: {
				...row.observation,
				observedAt: "2026-12-17T00:00:00.101Z",
			},
		},
	]) {
		const r = redactedReview(
			producerEntry,
			producerPnl,
			{ ...producerControl, algorithms: [{ ...row, ...patch }] },
			start,
			end,
		);
		assert.equal(r.readiness.status, null);
		assert.ok(r.evidence.reasons.includes("control_unavailable"));
	}
	// Stop increments the controller revision; older ledger IDs remain valid lineage.
	const stopped = redactedReview(
		producerEntry,
		producerPnl,
		{
			...producerControl,
			algorithms: [
				{
					...row,
					desiredEnabled: false,
					revision: 8,
					stopStatus: "confirmed",
					observation: {
						...row.observation,
						observedRevision: 8,
						status: "STOPPED",
						observedAt: start,
						freshUntil: null,
					},
				},
			],
		},
		start,
		end,
	);
	assert.equal(stopped.readiness.status, "STOPPED");
	assert.equal(stopped.evidence.lineage, "matched");
	for (const patch of [
		{ mode: "live", modes: ["live"] },
		{
			lineage: {
				...producerPnl.lineage,
				assignment_ids: ["market-maker:preview"],
			},
		},
	]) {
		const r = redactedReview(
			producerEntry,
			{ ...producerPnl, ...patch },
			producerControl,
			start,
			end,
		);
		assert.equal(r.activity.filledOrders, null);
		assert.equal(r.settled.netPnlUsdc, null);
	}
	const foreignControl = redactedReview(
		producerEntry,
		producerPnl,
		{ ...producerControl, environment: "production" },
		start,
		end,
	);
	assert.equal(foreignControl.readiness.status, null);
	assert.equal(foreignControl.activity.filledOrders, null);
});
