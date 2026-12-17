// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Read-only scorecard from a private run manifest and bounded account reads. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PolyAccountAlgorithmNetPnlQuerySchema } from "../../packages/poly-node-contracts/src/poly.account.algorithm-net-pnl.v1.contract";

const ALGORITHM = "poly.market-maker.two-sided";
export interface Run {
	account: string;
	mode: "live" | "paper";
	start: string;
	end: string;
	description: string;
	purpose: string;
	settings: string;
	stopPolicy: "first_order" | "continuous";
	assignmentIds: string[];
	configDigest: string;
	algoVersion: string;
	seed?: { amountUsdc: number; provenance: string } | undefined;
}
type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj =>
	x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : {};
const str = (x: unknown): string | null =>
	typeof x === "string" && x.length > 0 ? x : null;
const num = (x: unknown): number | null =>
	typeof x === "number" && Number.isFinite(x) ? x : null;
const show = (x: unknown): string =>
	x === null || x === undefined || x === ""
		? "GAP"
		: String(x).replace(/[\r\n]+/g, " ");
export interface Evidence {
	pnl: unknown;
	attemptPages: unknown[] | null;
	attemptsReason?: string | undefined;
	pnlReason?: string | undefined;
	portfolio?: unknown;
	portfolioAccount?: string | undefined;
	portfolioReason?: string | undefined;
	controls?: unknown;
	controlsReason?: string | undefined;
}

export function buildScorecard(
	run: Run,
	evidence: Evidence,
): { text: string; coverage: Record<string, string> } {
	const pnl = obj(evidence.pnl),
		settled = obj(pnl.settled),
		open = obj(pnl.open),
		activity = obj(pnl.activity),
		lineage = obj(pnl.lineage);
	const scoped =
		pnl.billing_account_id === run.account &&
		pnl.algorithm_id === ALGORITHM &&
		pnl.mode === run.mode &&
		pnl.window_start === run.start &&
		pnl.window_end === run.end &&
		Array.isArray(pnl.modes) &&
		pnl.modes.every((m) => m === run.mode);
	const lineageOk =
		lineage.complete === true &&
		Array.isArray(lineage.assignment_ids) &&
		lineage.assignment_ids.every(
			(id) => typeof id === "string" && run.assignmentIds.includes(id),
		) &&
		lineage.algorithm_version_id === run.algoVersion &&
		lineage.config_hash === run.configDigest;
	const isolated = scoped && activity.as_of_complete === true && lineageOk;
	const scopeReason = !evidence.pnl
		? (evidence.pnlReason ?? "pnl_read_unavailable")
		: !scoped
			? "scope_mismatch"
			: !lineageOk
				? "lineage_mismatch"
				: activity.as_of_complete !== true
					? "cutoff_unproven"
					: null;

	const complete =
		isolated &&
		settled.lookback_complete === true &&
		typeof pnl.read_at === "string" &&
		Date.parse(pnl.read_at) >= Date.parse(run.end) &&
		(pnl.outcomes_as_of === null ||
			(typeof pnl.outcomes_as_of === "string" &&
				Date.parse(pnl.outcomes_as_of) <= Date.parse(run.end))) &&
		[
			"unknown_fee_fills",
			"fill_size_unknown",
			"net_short_tokens",
			"outcome_conflicts",
			"lookback_truncated",
		].every((k) => num(settled[k]) === 0);
	const pages = Array.isArray(evidence.attemptPages)
		? evidence.attemptPages
		: null;
	let valid =
			pages !== null &&
			pages.length > 0 &&
			pages.length <= 20 &&
			!evidence.attemptsReason,
		missingLedger = false,
		stamp: string | null = null;
	const attempts: Obj[] = [];
	for (let i = 0; i < (pages?.length ?? 0); i++) {
		const envelope = obj(pages?.[i]);
		const page = obj(envelope.response),
			coverage = obj(page.completeness),
			cursor = str(page.next_cursor);
		const pageScoped =
			envelope.requestCursor ===
				(i === 0 ? null : str(obj(obj(pages?.[i - 1]).response).next_cursor)) &&
			page.billing_account_id === run.account &&
			page.mode === run.mode &&
			page.outcome === "all" &&
			page.since === run.start &&
			page.until === run.end &&
			Boolean(str(page.captured_at)) &&
			(stamp === null || stamp === page.captured_at);
		if (
			pageScoped &&
			typeof coverage.attempts_missing_ledger_row === "number" &&
			coverage.attempts_missing_ledger_row > 0
		)
			missingLedger = true;
		if (
			!pageScoped ||
			!Array.isArray(page.attempts) ||
			page.truncated !== Boolean(cursor) ||
			coverage.truncated !== Boolean(cursor) ||
			coverage.complete !== !cursor ||
			coverage.attempts_missing_ledger_row !== 0 ||
			i < (pages?.length ?? 0) - 1 !== Boolean(cursor)
		)
			valid = false;
		stamp = str(page.captured_at);
		for (const item of Array.isArray(page.attempts) ? page.attempts : []) {
			const r = obj(item),
				alg = obj(r.algorithm),
				time = Date.parse(String(r.decided_at));
			if (
				r.mode !== run.mode ||
				alg.availability !== "observed" ||
				alg.algorithm_id !== ALGORITHM ||
				!run.assignmentIds.includes(String(alg.assignment_id)) ||
				alg.algorithm_version_id !== run.algoVersion ||
				alg.config_hash !== run.configDigest ||
				!str(r.attempt_id) ||
				!Number.isFinite(time) ||
				time < Date.parse(run.start) ||
				time >= Date.parse(run.end) ||
				!["placed", "skipped", "error"].includes(
					String(obj(r.decision).outcome),
				)
			)
				valid = false;
			attempts.push(r);
		}
	}
	if (new Set(attempts.map((a) => a.attempt_id)).size !== attempts.length)
		valid = false;
	const ledgerReason = missingLedger ? "ledger_incomplete" : null;
	const net = complete && !missingLedger ? num(settled.net_pnl_usdc) : null;
	const markets = complete && !missingLedger ? num(settled.markets) : null;
	const skips = valid
		? attempts.filter((a) => obj(a.decision).outcome === "skipped").length
		: null;
	const activityOk = isolated && !missingLedger;
	const placed = activityOk ? num(activity.placed_orders) : null,
		fills =
			activityOk && activity.execution_window_complete === true
				? num(activity.filled_orders)
				: null,
		filledMarkets =
			activityOk && activity.execution_window_complete === true
				? num(activity.filled_markets)
				: null;
	const min =
			activityOk && activity.sizes_complete === true
				? num(activity.min_size_usdc)
				: null,
		max =
			activityOk && activity.sizes_complete === true
				? num(activity.max_size_usdc)
				: null;
	const cost =
		isolated &&
		!missingLedger &&
		settled.lookback_complete === true &&
		activity.open_cost_complete === true
			? num(open.cost_usdc)
			: null;
	const portfolio = obj(evidence.portfolio),
		overview = obj(portfolio.overview),
		execution = obj(portfolio.execution),
		positionFact = obj(obj(portfolio.facts).positions);
	const positions =
		evidence.portfolioAccount === run.account &&
		overview.account_kind === (run.mode === "paper" ? "paper" : "privy_live") &&
		portfolio.capturedAt === run.end &&
		execution.capturedAt === run.end &&
		positionFact.status === "fresh" &&
		positionFact.complete === true &&
		positionFact.observedAt === run.end &&
		Array.isArray(execution.live_positions) &&
		num(execution.live_position_count) === execution.live_positions.length
			? num(execution.live_position_count)
			: null;
	const economicsReason =
		ledgerReason ??
		scopeReason ??
		(settled.lookback_complete !== true
			? "history_incomplete"
			: typeof pnl.read_at !== "string" ||
					Date.parse(pnl.read_at) < Date.parse(run.end) ||
					(pnl.outcomes_as_of !== null &&
						(typeof pnl.outcomes_as_of !== "string" ||
							Date.parse(pnl.outcomes_as_of) > Date.parse(run.end)))
				? "cutoff_unproven"
				: num(settled.unknown_fee_fills) !== 0
					? "fee_basis_unavailable"
					: num(settled.fill_size_unknown) !== 0
						? "fill_size_unavailable"
						: num(settled.net_short_tokens) !== 0
							? "net_short"
							: num(settled.outcome_conflicts) !== 0
								? "outcome_conflict"
								: num(settled.lookback_truncated) !== 0
									? "history_incomplete"
									: net === null
										? "settlement_unavailable"
										: "available");
	const activityReason =
		ledgerReason ??
		scopeReason ??
		(activity.execution_window_complete !== true
			? "cohort_cutoff_unproven"
			: fills === null || filledMarkets === null
				? "cohort_data_unavailable"
				: "available");
	const sizeReason =
		ledgerReason ??
		scopeReason ??
		(activity.sizes_complete !== true || min === null || max === null
			? "size_unavailable"
			: "available");
	const placedReason =
		ledgerReason ??
		scopeReason ??
		(placed === null ? "placement_data_unavailable" : "available");
	const costReason =
		ledgerReason ??
		scopeReason ??
		(settled.lookback_complete !== true
			? "history_incomplete"
			: activity.open_cost_complete !== true || cost === null
				? "open_cost_unavailable"
				: "available");
	const attemptsReason = missingLedger
		? "ledger_incomplete"
		: valid
			? "available"
			: (evidence.attemptsReason ?? "attempts_incomplete");
	const coverage = {
		economics: economicsReason,
		cohort: activityReason,
		placements: placedReason,
		size: sizeReason,
		openCost: costReason,
		attempts: attemptsReason,
		positions:
			positions === null
				? (evidence.portfolioReason ?? "position_cutoff_unavailable")
				: "available",
		fidelity: "not_measured",
		openOrders: "venue_readback_unavailable",
		pairCost: "inputs_unavailable",
		residualPnl: "inputs_unavailable",
		cancelLatency: "samples_unavailable",
		markout60s: "tape_unavailable",
		cells: "per_condition_coverage_unavailable",
	};
	const measured = (value: number | null, reason: string): string =>
		value === null ? `GAP (${show(reason)})` : show(value);
	const takeaway =
		run.stopPolicy === "first_order"
			? "first_order excluded from profitability comparisons"
			: net === null
				? "insufficient complete isolated economics, investigate gaps"
				: `settled net ${net} USDC, assess only against a matched arm`;
	const text = [
		`Identity — ${show(run.description)} | ${run.mode} | ${ALGORITHM} | ${run.algoVersion.slice(0, 15)}`,
		`Window/settings — ${Number(((Date.parse(run.end) - Date.parse(run.start)) / 60000).toFixed(2))} min (window, lifecycle GAP) | seed ${run.seed ? `${run.seed.amountUsdc} USDC declared (${show(run.seed.provenance)})` : "GAP (unavailable)"} | declared ${show(run.settings)} | config ${run.configDigest.slice(0, 15)} | stop ${show(run.stopPolicy)}`,
		`Activity — orders placed in window, cohort filled markets ${measured(filledMarkets, activityReason)} | filled orders ${measured(fills, activityReason)}${fills === null ? "" : " (state at cutoff)"} | placed ${measured(placed, placedReason)} | account positions ${show(positions)}${positions === null ? " (cutoff or scope unavailable)" : " (snapshot at cutoff)"} | skips ${show(skips)} | size ${min === null || max === null ? `GAP (${show(sizeReason)})` : `${min}–${max}`} USDC`,
		`Economics/risk — settled net ${measured(net, economicsReason)} USDC | net/settled market ${measured(net !== null && markets !== null && markets > 0 ? Number((net / markets).toFixed(6)) : null, economicsReason === "available" ? "no_settled_markets" : economicsReason)} | unsettled buy cost ${measured(cost, costReason)}${cost === null ? "" : " (in-lookback)"} | unmatched cost GAP (missing legs) | 60s markout GAP (tape unavailable, n GAP)`,
		`Takeaway — ${takeaway} | fidelity GAP (unverified) | open orders GAP (venue readback unavailable)${valid ? "" : ` | attempts GAP (${show(attemptsReason)})`}`,
	].join("\n");
	return { text, coverage };
}
export function scorecard(run: Run, evidence: Evidence): string {
	return buildScorecard(run, evidence).text;
}
const allowed = [
	"https://poly.cognidao.org",
	"https://poly-test.cognidao.org",
	"https://poly-preview.cognidao.org",
];
export function keyForOrigin(origin: string): string {
	const base = new URL(origin);
	if (!allowed.includes(base.origin) || base.href !== `${base.origin}/`)
		throw new Error("unsupported origin");
	return base.origin === allowed[0]
		? "COGNI_NODE_API_KEY"
		: base.origin === allowed[1]
			? "COGNI_NODE_API_KEY_CANDIDATE"
			: "COGNI_NODE_API_KEY_PREVIEW";
}
async function get(url: URL, key: string): Promise<Obj> {
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${key}` },
		signal: AbortSignal.timeout(15000),
		redirect: "error",
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return obj(await res.json());
}
export async function collect(
	run: Run,
	origin: string,
	key: string,
): Promise<Evidence> {
	keyForOrigin(origin);
	const base = new URL(origin);
	const p = new URL("/api/v1/poly/account/algorithm-net-pnl", base);
	p.search = new URLSearchParams({
		billing_account_id: run.account,
		algorithm_id: ALGORITHM,
		mode: run.mode,
		window_start: run.start,
		window_end: run.end,
	}).toString();
	let pnl: unknown = null,
		pnlReason: string | undefined;
	try {
		pnl = await get(p, key);
	} catch (e) {
		pnlReason = e instanceof Error ? e.message : "unavailable";
	}
	async function scoped(
		path: string,
	): Promise<{ value?: unknown; reason?: string }> {
		const url = new URL(path, base);
		url.search = new URLSearchParams({
			billing_account_id: run.account,
		}).toString();
		try {
			return { value: await get(url, key) };
		} catch (e) {
			return { reason: e instanceof Error ? e.message : "unavailable" };
		}
	}
	const [portfolio, controls] = await Promise.all([
		scoped("/api/v1/poly/account/portfolio-snapshot"),
		scoped("/api/v1/poly/account/algorithms"),
	]);
	const saved = {
		pnl,
		pnlReason,
		portfolio: portfolio.value,
		portfolioAccount: run.account,
		portfolioReason: portfolio.reason,
		controls: controls.value,
		controlsReason: controls.reason,
	};
	const pages: unknown[] = [];
	let cursor: string | null = null,
		captured: string | null = null;
	try {
		for (let page = 0; page < 20; page++) {
			const url = new URL("/api/v1/poly/account/recent-attempts", base),
				q = new URLSearchParams({
					billing_account_id: run.account,
					algorithm_id: ALGORITHM,
					mode: run.mode,
					outcome: "all",
					since: run.start,
					until: run.end,
					limit: "200",
				});
			if (cursor && captured) {
				q.set("cursor", cursor);
				q.set("captured_at", captured);
			}
			url.search = q.toString();
			const data = await get(url, key);
			pages.push({ requestCursor: cursor, response: data });
			captured ??= str(data.captured_at);
			cursor = str(data.next_cursor);
			if (!cursor) return { ...saved, attemptPages: pages };
			if (!captured) throw new Error("missing captured_at");
		}
		throw new Error("page cap");
	} catch (e) {
		return {
			...saved,
			attemptPages: pages,
			attemptsReason: e instanceof Error ? e.message : "unavailable",
		};
	}
}
export function validateRun(input: unknown): Run {
	const r = obj(input);
	const query = PolyAccountAlgorithmNetPnlQuerySchema.safeParse({
		billing_account_id: r.account,
		algorithm_id: ALGORITHM,
		mode: r.mode,
		window_start: r.start,
		window_end: r.end,
	});
	if (
		!query.success ||
		!Array.isArray(r.assignmentIds) ||
		r.assignmentIds.length === 0 ||
		r.assignmentIds.length > 200 ||
		!r.assignmentIds.every((x) => Boolean(str(x))) ||
		new Set(r.assignmentIds).size !== r.assignmentIds.length ||
		(r.mode !== "live" && r.mode !== "paper") ||
		(r.stopPolicy !== "first_order" && r.stopPolicy !== "continuous") ||
		(r.seed !== undefined &&
			(num(obj(r.seed).amountUsdc) === null ||
				(num(obj(r.seed).amountUsdc) ?? -1) < 0 ||
				!str(obj(r.seed).provenance))) ||
		!["description", "purpose", "settings"].every((k) => Boolean(str(r[k]))) ||
		![r.configDigest, r.algoVersion].every(
			(v) => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v),
		)
	)
		throw new Error("invalid run manifest");
	return {
		...r,
		start: new Date(String(r.start)).toISOString(),
		end: new Date(String(r.end)).toISOString(),
	} as unknown as Run;
}
async function main() {
	const [file, originArg, flag] = process.argv.slice(2);
	const json = originArg === "--json" || flag === "--json";
	const origin = originArg === "--json" ? undefined : originArg;
	if (!file)
		throw new Error(
			"Usage: tsx scripts/quant/maker-scorecard.ts <private-run.json> [node origin]",
		);
	const input = obj(JSON.parse(readFileSync(file, "utf8"))),
		run = validateRun(input.run);
	const key = origin ? process.env[keyForOrigin(origin)] : undefined;
	if (origin && !key) throw new Error("missing environment-specific node key");
	if (!origin && !input.evidence) throw new Error("fixture evidence required");
	const evidence = origin
		? await collect(run, origin, key ?? "")
		: (obj(input.evidence) as unknown as Evidence);
	const { text, coverage } = buildScorecard(run, evidence);
	if (json)
		console.log(
			JSON.stringify(
				{
					run,
					scorecard: text.split("\n"),
					evidence,
					coverage,
				},
				null,
				2,
			),
		);
	else console.log(text);
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
	main().catch((e) => {
		console.error(e instanceof Error ? e.message : String(e));
		process.exitCode = 1;
	});
