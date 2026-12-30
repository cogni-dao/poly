#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * CLI for binding `poly.algorithm-net-pnl@1` (`maker-net-pnl-7d`) to
 * `goal-dao-profit` (`market-making-roadmap` P2).
 *
 * Uses pure schema-validated payload helpers from
 * `app/src/features/algorithms/market-maker/kpi-binding.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	buildGoalDaoProfitUpdateEntry,
	buildMakerNetPnlKpiPayload,
	buildPortfolioNetPnlKpiPayload,
	DEFAULT_PROD_BILLING_ACCOUNT_ID,
	type ExistingKnowledgeGoal,
} from "../../app/src/features/algorithms/market-maker/kpi-binding";

const HUB_ORIGIN = "https://poly.cognidao.org";
const HTTP_TIMEOUT_MS = 15_000;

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

async function listAllMetricIds(
	headers: Record<string, string>,
): Promise<Set<string>> {
	const ids = new Set<string>();
	let cursor: string | null = null;
	for (let page = 0; page < 20; page++) {
		const qs = new URLSearchParams({ limit: "50" });
		if (cursor) qs.set("after", cursor);
		const res = await fetch(`${HUB_ORIGIN}/api/v1/metrics?${qs.toString()}`, {
			headers,
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		});
		if (!res.ok) {
			throw new Error(`/api/v1/metrics failed with HTTP ${res.status}`);
		}
		const body = (await res.json()) as {
			items?: Array<{ definition?: { id?: string } }>;
			nextCursor?: string | null;
		};
		for (const item of body.items ?? []) {
			if (item.definition?.id) ids.add(item.definition.id);
		}
		if (!body.nextCursor) break;
		cursor = body.nextCursor;
	}
	return ids;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	let accountId = DEFAULT_PROD_BILLING_ACCOUNT_ID;
	let scope: "maker" | "portfolio" = "maker";
	let apply = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--apply") apply = true;
		else if (args[i] === "--dry-run") apply = false;
		else if (args[i] === "--account" && args[i + 1])
			accountId = args[++i] as string;
		else if (args[i] === "--scope" && args[i + 1]) {
			const next = args[++i];
			if (next !== "maker" && next !== "portfolio") {
				throw new Error(`Invalid --scope value: ${next}`);
			}
			scope = next;
		} else throw new Error(`Unknown flag: ${args[i]}`);
	}

	const payload =
		scope === "portfolio"
			? buildPortfolioNetPnlKpiPayload(accountId)
			: buildMakerNetPnlKpiPayload(accountId);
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
	const [goalRes, metricIds] = await Promise.all([
		fetch(`${HUB_ORIGIN}/api/v1/knowledge/goal-dao-profit`, {
			headers,
			signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		}),
		listAllMetricIds(headers),
	]);
	if (!goalRes.ok) {
		throw new Error(`/api/v1/knowledge/goal-dao-profit HTTP ${goalRes.status}`);
	}
	const goal = (await goalRes.json()) as ExistingKnowledgeGoal;
	const metricExists = metricIds.has(payload.metricId);
	const goalUpdateEntry = buildGoalDaoProfitUpdateEntry(
		goal,
		payload.kpiBinding,
	);
	const existingList = Array.isArray(goal.kpiBindings) ? goal.kpiBindings : [];
	const hasBinding = existingList.some(
		(b) =>
			typeof b === "object" &&
			b !== null &&
			(b as { metricId?: unknown }).metricId === payload.metricId,
	);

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
						entry: goalUpdateEntry,
					},
				]),
	];

	if (!apply || edits.length === 0) {
		console.log(
			JSON.stringify(
				{
					mode: apply ? "already_bound" : "dry_run",
					metricId: payload.metricId,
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
		signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
		body: JSON.stringify({
			message: `Bind poly.algorithm-net-pnl@1 (${payload.metricId}) to goal-dao-profit`,
			idempotencyKey: `bind-${payload.metricId}-${accountId.slice(0, 8)}`,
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
