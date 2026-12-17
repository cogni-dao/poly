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
	attemptsReason?: string;
}

export function scorecard(run: Run, evidence: Evidence): string {
	const pnl = obj(evidence.pnl),
		settled = obj(pnl.settled),
		open = obj(pnl.open),
		activity = obj(pnl.activity),
		lineage = obj(pnl.lineage);
	const isolated =
		pnl.billing_account_id === run.account &&
		pnl.algorithm_id === ALGORITHM &&
		pnl.mode === run.mode &&
		pnl.window_start === run.start &&
		pnl.window_end === run.end &&
		Array.isArray(pnl.modes) &&
		pnl.modes.every((m) => m === run.mode) &&
		lineage.complete === true &&
		Array.isArray(lineage.assignment_ids) &&
		lineage.assignment_ids.every(
			(id) => typeof id === "string" && run.assignmentIds.includes(id),
		) &&
		lineage.algorithm_version_id === run.algoVersion &&
		lineage.config_hash === run.configDigest;
	const complete =
		isolated &&
		settled.lookback_complete === true &&
		[
			"unknown_fee_fills",
			"fill_size_unknown",
			"net_short_tokens",
			"outcome_conflicts",
			"lookback_truncated",
		].every((k) => num(settled[k]) === 0);
	const net = complete ? num(settled.net_pnl_usdc) : null,
		markets = complete ? num(settled.markets) : null;
	const pages = Array.isArray(evidence.attemptPages)
		? evidence.attemptPages
		: null;
	let valid = pages !== null && pages.length > 0 && pages.length <= 20,
		stamp: string | null = null;
	const attempts: Obj[] = [];
	for (let i = 0; i < (pages?.length ?? 0); i++) {
		const envelope = obj(pages?.[i]);
		const page = obj(envelope.response),
			coverage = obj(page.completeness),
			cursor = str(page.next_cursor);
		if (
			envelope.requestCursor !==
				(i === 0 ? null : str(obj(obj(pages?.[i - 1]).response).next_cursor)) ||
			page.billing_account_id !== run.account ||
			page.mode !== run.mode ||
			page.outcome !== "all" ||
			page.since !== run.start ||
			page.until !== run.end ||
			!str(page.captured_at) ||
			(stamp !== null && stamp !== page.captured_at) ||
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
	const skips = valid
		? attempts.filter((a) => obj(a.decision).outcome === "skipped").length
		: null;
	const activityOk = isolated && activity.complete === true;
	const placed = activityOk ? num(activity.placed_orders) : null,
		fills = activityOk ? num(activity.filled_orders) : null,
		filledMarkets = activityOk ? num(activity.filled_markets) : null;
	const min =
			activityOk && activity.sizes_complete === true
				? num(activity.min_size_usdc)
				: null,
		max =
			activityOk && activity.sizes_complete === true
				? num(activity.max_size_usdc)
				: null;
	const positions =
		isolated &&
		settled.lookback_complete === true &&
		activity.open_positions_complete === true
			? num(activity.open_positions)
			: null;
	const cost =
		isolated && settled.lookback_complete === true ? num(open.cost_usdc) : null;
	const takeaway =
		run.stopPolicy === "first_order"
			? "first_order excluded from profitability comparisons"
			: net === null
				? "insufficient complete isolated economics, investigate gaps"
				: `settled net ${net} USDC, assess only against a matched arm`;
	return [
		`Identity — ${show(run.description)} | ${run.mode} | ${ALGORITHM} | ${run.algoVersion.slice(0, 15)} | ${show(run.purpose)}`,
		`Window/settings — ${run.start} to ${run.end} (${Number(((Date.parse(run.end) - Date.parse(run.start)) / 60000).toFixed(2))} min) | ${show(run.settings)} | digest ${run.configDigest.slice(0, 15)} | stop ${show(run.stopPolicy)}`,
		`Activity — filled markets ${show(filledMarkets)} | placed orders ${show(placed)} | filled orders ${show(fills)} | skips ${show(skips)} | submitted size ${show(min)}–${show(max)} USDC | in-lookback open token positions ${show(positions)}`,
		`Economics/risk — settled net ${show(net)} USDC | settled markets ${show(markets)} | net/market ${show(net !== null && markets !== null && markets > 0 ? Number((net / markets).toFixed(6)) : null)} | in-lookback unsettled buy cost ${show(cost)} USDC | unmatched exposure GAP | ${isolated ? "lineage verified" : "lineage or scope GAP"}${valid ? "" : " | attempts GAP"}`,
		`Takeaway — ${takeaway}`,
	].join("\n");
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
	let pnl: unknown = null;
	try {
		pnl = await get(p, key);
	} catch {
		/* GAP */
	}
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
			if (!cursor) return { pnl, attemptPages: pages };
			if (!captured) throw new Error("missing captured_at");
		}
		throw new Error("page cap");
	} catch (e) {
		return {
			pnl,
			attemptPages: null,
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
	const [file, origin] = process.argv.slice(2);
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
	console.log(scorecard(run, evidence));
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
	main().catch((e) => {
		console.error(e instanceof Error ? e.message : String(e));
		process.exitCode = 1;
	});
