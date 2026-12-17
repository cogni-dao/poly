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
