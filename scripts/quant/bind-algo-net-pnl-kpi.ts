#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Validated knowledge contribution builder & applier for binding
 * `poly.algorithm-net-pnl@1` (`maker-net-pnl-7d`) to `goal-dao-profit`
 * (`market-making-roadmap` P2).
 *
 * Validates both `StoredMetricSpecSchema` and `KpiBindingsSchema` locally
 * before checking or posting to `/api/v1/knowledge/contributions`.
 *
 * Usage:
 *   set -a && source .env.cogni && set +a
 *   pnpm exec tsx scripts/quant/bind-algo-net-pnl-kpi.ts [--account <uuid>] [--dry-run | --apply]
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	KpiBindingsSchema,
	StoredMetricSpecSchema,
} from "@cogni-dao/metrics/contracts";

const DEFAULT_PROD_ACCOUNT = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
const METRIC_ID = "maker-net-pnl-7d";
const HUB_ORIGIN = "https://poly.cognidao.org";

export function buildMakerNetPnlKpiPayload(billingAccountId: string) {
	const metricSpec = {
		calculatorId: "poly.algorithm-net-pnl@1",
		params: {
			algorithm_id: MAKER_ALGORITHM_ID,
			billing_account_id: billingAccountId,
			days: 7,
			output: "net_pnl",
		},
		cadenceSeconds: 3600,
		maxAgeSeconds: 7200,
		band: {
			comparator: "gte" as const,
			target: { value: 0, unit: "usdc" },
			breach: "failing" as const,
		},
		brief: {
			summary:
				"Seven-day realized net P&L after fees for the production two-sided market maker.",
			justification:
				"Directly measures goal-dao-profit from settled order-ledger fills, payouts, and maker fees.",
		},
	};
	const parsedSpec = StoredMetricSpecSchema.parse(metricSpec);
	const kpiBindings = KpiBindingsSchema.parse([
		{
			metricId: METRIC_ID,
			comparator: "gte",
			target: { value: 0, unit: "usdc" },
		},
	]);

	return {
		metricSpec: parsedSpec,
		kpiBindings,
		metricEntry: {
			id: METRIC_ID,
			domain: "strategy",
			title: "Market maker 7d net P&L",
			content:
				"Realized 7-day net P&L after fees (`usdc`) for `poly.market-maker.two-sided` on the flagship production account (`poly.algorithm-net-pnl@1`), computed over settled ledger cohorts and saved payouts.",
			useWhen:
				"Checking goal-dao-profit KPI performance or evaluating market maker P2-P4 promotion gates.",
			entryType: "metric",
			tags: ["market-making", "kpi", "pnl"],
			metricSpec: parsedSpec,
		},
	};
}

function readNodeKey(): string | null {
	if (process.env.COGNI_NODE_API_KEY?.trim()) {
		return process.env.COGNI_NODE_API_KEY.trim();
	}
	const p = path.resolve(process.cwd(), ".env.cogni");
	if (!fs.existsSync(p)) return null;
	for (const line of fs.readFileSync(p, "utf8").split("\n")) {
		const m = line.match(/^\s*COGNI_NODE_API_KEY\s*=\s*(.*?)\s*$/);
		if (m?.[1]) return m[1].replace(/^["']|["']$/g, "").trim();
	}
	return null;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	let accountId = DEFAULT_PROD_ACCOUNT;
	let apply = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--apply") apply = true;
		else if (args[i] === "--dry-run") apply = false;
		else if (args[i] === "--account" && args[i + 1])
			accountId = args[++i] as string;
		else throw new Error(`Unknown flag: ${args[i]}`);
	}

	const payload = buildMakerNetPnlKpiPayload(accountId);
	const key = readNodeKey();
	if (!key) {
		console.log(
			JSON.stringify({ mode: "offline_validated", payload }, null, 2),
		);
		return;
	}

	const headers = {
		Authorization: `Bearer ${key}`,
		"Content-Type": "application/json",
	};
	const [goalRes, metricsRes] = await Promise.all([
		fetch(`${HUB_ORIGIN}/api/v1/knowledge/goal-dao-profit`, { headers }),
		fetch(`${HUB_ORIGIN}/api/v1/metrics`, { headers }),
	]);
	const goal = (await goalRes.json()) as {
		id: string;
		domain: string;
		title: string;
		content: string;
		useWhen?: string;
		entryType?: string;
		tags?: string[];
		kpiBindings?: unknown[];
	};
	const metrics = (await metricsRes.json()) as {
		items?: Array<{ definition?: { id?: string } }>;
	};
	const metricExists = Boolean(
		metrics.items?.some((it) => it.definition?.id === METRIC_ID),
	);
	const boundAlready = KpiBindingsSchema.safeParse(goal.kpiBindings ?? []);
	const hasBinding =
		boundAlready.success &&
		boundAlready.data.some((b) => b.metricId === METRIC_ID);

	const edits = [
		...(metricExists
			? []
			: [{ op: "insert" as const, entry: payload.metricEntry }]),
		...(hasBinding
			? []
			: [
					{
						op: "update" as const,
						targetRowId: "goal-dao-profit",
						entry: {
							id: goal.id,
							domain: goal.domain,
							title: goal.title,
							content: goal.content,
							useWhen: goal.useWhen,
							entryType: goal.entryType,
							tags: goal.tags,
							kpiBindings: payload.kpiBindings,
						},
					},
				]),
	];

	if (!apply || edits.length === 0) {
		console.log(
			JSON.stringify(
				{
					mode: apply ? "already_bound" : "dry_run",
					metricExists,
					hasBinding,
					editsCount: edits.length,
					edits,
				},
				null,
				2,
			),
		);
		return;
	}

	const res = await fetch(`${HUB_ORIGIN}/api/v1/knowledge/contributions`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			message:
				"Bind poly.algorithm-net-pnl@1 (maker-net-pnl-7d) to goal-dao-profit",
			idempotencyKey: `bind-maker-net-pnl-${accountId.slice(0, 8)}`,
			edits,
		}),
	});
	const body = await res.json();
	console.log(JSON.stringify({ status: res.status, body }, null, 2));
	if (!res.ok) process.exitCode = 1;
}

const isMain =
	typeof process.argv[1] === "string" &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
