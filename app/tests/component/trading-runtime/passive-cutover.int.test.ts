// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Real PostgreSQL, actual route and real evaluator across isolated processes. */
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeReadinessSchema } from "@cogni/poly-node-contracts";
import {
	createPassivePlanner,
	DEFAULT_MARKET_MAKER_CONFIG,
	evaluateAlgorithm,
	type MarketMakerInput,
	marketMakerDefinition,
	resolveMarketMakerEntryConfig,
	resolveRuntimeEndpoint,
	validateRuntimeSnapshot,
} from "@cogni/poly-trading-runtime";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { afterAll, describe, expect, it } from "vitest";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const TOKEN = "a".repeat(64),
	PROBE = "b".repeat(64),
	OTHER = "c".repeat(64);
const children: ChildProcess[] = [];
const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const db = getSeedDb();
const account = randomUUID(),
	user = randomUUID();
const policy = {
	config: {
		...DEFAULT_MARKET_MAKER_CONFIG,
		engineVersion: "v1" as const,
		cancelP95Ms: 100,
	},
	market: { kind: "condition" as const, conditionId: "0xc0ffee" },
	maxMarkets: 1,
	risk: { nightLossStopUsd: 10, lossBudgetUsd: 10, maxOpenCostUsd: 100 },
};
const config = resolveMarketMakerEntryConfig(
	policy.config,
	policy.market,
	1,
	"paper",
);
if (!config) throw new Error("invalid test planner config");
const assignment = "market-maker:candidate-a:r1:0xc0ffee";
function input(bid = 0.47): MarketMakerInput {
	const n = Date.now();
	return {
		nowMs: n,
		conditionId: "0xc0ffee",
		tokens: [
			{
				tokenId: "1001",
				outcome: "A",
				book: {
					bestBid: bid,
					bestAsk: bid + 0.02,
					bestBidShares: 100,
					bestAskShares: 100,
					observedAtMs: n,
				},
				metadata: {
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: n,
				},
			},
			{
				tokenId: "1002",
				outcome: "B",
				book: {
					bestBid: 0.98 - bid,
					bestAsk: 1 - bid,
					bestBidShares: 100,
					bestAskShares: 100,
					observedAtMs: n,
				},
				metadata: {
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
					observedAtMs: n,
				},
			},
		],
		game: {
			startedAtMs: n - 100000,
			ended: false,
			period: "Q2",
			observedAtMs: n,
		},
		account: { holdings: [], foreignExposure: [], observedAtMs: n },
		ownOrders: [],
	};
}
async function save(value: MarketMakerInput) {
	const e = evaluateAlgorithm({
		definition: marketMakerDefinition,
		input: value,
		config,
		implementationRevision: SHA,
		assignmentId: assignment,
		correlationId: randomUUID(),
	});
	await db.$client`insert into poly_algorithm_input_snapshots (billing_account_id,created_by_user_id,input_snapshot_id,algorithm_id,input_contract_version,canonical_input,quality) values (${account},${user},${e.lineage.input_snapshot_id},'poly.market-maker.two-sided','market-maker-facts-v2',${JSON.stringify(e.inputSnapshot.canonical_input)}::jsonb,'{}'::jsonb) on conflict do nothing`;
	await db.$client`insert into poly_copy_trade_decisions (billing_account_id,created_by_user_id,target_id,fill_id,outcome,intent,decided_at,mode,algorithm_id,algorithm_version_id,config_hash,input_snapshot_id,assignment_id,correlation_id) values (${account},${user},${randomUUID()},${randomUUID()},'skipped',${JSON.stringify({ code_version: marketMakerDefinition.codeVersion, condition_id: value.conditionId, run_facts: e.runFacts, planner_digest: "46037dc0cb10916235b0bf6daabd09145b240b58" })}::jsonb,${new Date().toISOString()}::timestamptz,'paper','poly.market-maker.two-sided',${e.lineage.algorithm_version_id},${e.lineage.config_hash},${e.lineage.input_snapshot_id},${assignment},${e.lineage.correlation_id})`;
	return e;
}
async function launch(role: string, env: Record<string, string>) {
	const child = fork(
		path.join(
			ROOT,
			"app/tests/component/trading-runtime/fixtures/passive-process.ts",
		),
		[role],
		{
			cwd: ROOT,
			execArgv: [
				"--conditions=react-server",
				"--conditions=import",
				"--import",
				"tsx",
			],
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				TSX_TSCONFIG_PATH: path.join(ROOT, "tsconfig.base.json"),
				NODE_ENV: "test",
				...env,
			},
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		},
	);
	children.push(child);
	let output = "";
	child.stderr?.on("data", (b) => {
		output += String(b);
	});
	return await new Promise<{ port: number; pid: number; bootId?: string }>(
		(resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`process startup timeout: ${output}`)),
				15000,
			);
			child.once("message", (value) => {
				clearTimeout(timer);
				resolve(value as { port: number; pid: number; bootId?: string });
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`process exit ${code}: ${output}`));
			});
		},
	);
}
const body = (override = {}) =>
	JSON.stringify({
		protocolVersion: 1,
		node: "poly",
		environment: "candidate-a",
		controlId: account,
		...override,
	});
async function read(origin: string, token = TOKEN, override = {}) {
	return fetch(`${origin}/api/v1/poly/runtime/snapshot`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}` },
		body: body(override),
	});
}
afterAll(async () => {
	for (const child of children) {
		if (child.exitCode !== null) continue;
		const done = once(child, "exit");
		if (child.connected) child.send("stop", () => {});
		else child.kill("SIGTERM");
		const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
		await done;
		clearTimeout(timer);
	}
});
describe("passive trading boundary", () => {
	it("consumes changed books through A → B → A, fails closed and cannot dispatch", async () => {
		const started = Date.now();
		await db.$client`insert into users (id,wallet_address) values (${user},${`0x${user.replaceAll("-", "").padEnd(40, "0")}`})`;
		await db.$client`insert into billing_accounts (id,owner_user_id,balance_credits) values (${account},${user},0)`;
		await db.$client`insert into poly_algorithm_controls (billing_account_id,environment,algorithm_id,desired_enabled,revision,config,risk_start) values (${account},'candidate-a','poly.market-maker.two-sided',1,1,${JSON.stringify(policy)}::jsonb,now())`;
		const appEnv = {
			DATABASE_URL: process.env.DATABASE_URL ?? "",
			DATABASE_SERVICE_URL: process.env.DATABASE_SERVICE_URL ?? "",
			APP_ENV: "test",
			COGNI_REPO_PATH: ROOT,
			DEPLOY_ENVIRONMENT: "candidate-a",
			APP_BUILD_SHA: SHA,
			POLY_RUNTIME_READ_TOKEN: TOKEN,
			POLY_RUNTIME_READ_CONTROL_IDS: account,
			DISABLE_TELEMETRY: "true",
		};
		const [a, b] = await Promise.all([
			launch("app", appEnv),
			launch("app", { ...appEnv, APP_BUILD_SHA: "a".repeat(40) }),
		]);
		let target = `http://127.0.0.1:${a.port}`;
		let forwarded = 0;
		const router = createServer(async (req, res) => {
			forwarded++;
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(Buffer.from(c));
			const response = await fetch(`${target}${req.url}`, {
				method: req.method ?? "POST",
				headers: { authorization: req.headers.authorization ?? "" },
				body: Buffer.concat(chunks),
			});
			res.writeHead(response.status);
			res.end(await response.text());
		});
		await new Promise<void>((resolve) =>
			router.listen(0, "127.0.0.1", resolve),
		);
		try {
			const origin = `http://127.0.0.1:${(router.address() as { port: number }).port}`;
			const worker = await launch("worker", {
				PASSIVE_TEST_CONFIG: JSON.stringify({
					environment: "candidate-a",
					buildSha: SHA,
					imageDigest: `sha256:${"d".repeat(64)}`,
					configFingerprint: `sha256:${"e".repeat(64)}`,
					readToken: TOKEN,
					probeToken: PROBE,
					controlId: account,
					appOrigin: origin,
					port: 0,
				}),
			});
			const probe = async () =>
				fetch(`http://127.0.0.1:${worker.port}/readyz`, {
					headers: { authorization: `Bearer ${PROBE}` },
				});
			const first = await save(input());
			const direct = await read(origin);
			const directText = await direct.text();
			expect(direct.status, directText).toBe(200);
			const r1 = await probe();
			expect(r1.status).toBe(200);
			const p1 = await r1.json();
			expect(RuntimeReadinessSchema.parse(p1).status).toBe("ready");
			expect(
				p1.evaluation.decision.orders.map(
					(o: { limit_price: number }) => o.limit_price,
				),
			).toEqual([0.47, 0.51]);
			expect(p1.snapshotId).toBe(first.lineage.input_snapshot_id);
			target = `http://127.0.0.1:${b.port}`;
			const second = await save(input(0.57));
			const r2 = await probe();
			expect(r2.status).toBe(200);
			const p2 = await r2.json();
			expect(
				p2.evaluation.decision.orders.map(
					(o: { limit_price: number }) => o.limit_price,
				),
			).toEqual([0.57, 0.41]);
			expect(p2.snapshotId).toBe(second.lineage.input_snapshot_id);
			expect(p2.snapshotId).not.toBe(p1.snapshotId);
			expect(p2.bootId).toBe(worker.bootId);
			expect(p2.sourceBuildSha).toBe("a".repeat(40));
			target = `http://127.0.0.1:${a.port}`;
			await save(input());
			const r3 = await probe();
			expect(r3.status).toBe(200);
			expect((await r3.json()).bootId).toBe(worker.bootId);
			expect((await read(origin, "", {})).status).toBe(401);
			expect((await read(origin, OTHER)).status).toBe(401);
			expect(
				(await read(origin, TOKEN, { environment: "production" })).status,
			).toBe(403);
			expect(
				(await read(origin, TOKEN, { controlId: randomUUID() })).status,
			).toBe(403);
			expect((await read(origin, TOKEN, { protocolVersion: 2 })).status).toBe(
				409,
			);
			const dispatch = await fetch(`http://127.0.0.1:${worker.port}/dispatch`, {
				method: "POST",
				headers: { authorization: `Bearer ${PROBE}` },
			});
			expect(dispatch.status).toBe(403);
			expect(await dispatch.json()).toEqual({
				error: "passive_dispatch_refused",
			});
			const before =
				await db.$client`select count(*)::int as n from poly_copy_trade_fills where billing_account_id=${account}`;
			expect(before[0]?.n).toBe(0);
			await db.$client`update poly_algorithm_controls set revision=2,updated_at=now() where billing_account_id=${account}`;
			expect((await probe()).status).toBe(503);
			await db.$client`update poly_algorithm_controls set revision=1,updated_at=now()-interval '1 minute' where billing_account_id=${account}`;
			const stale = input();
			const staleInput = {
				...stale,
				tokens: stale.tokens.map((t) => ({
					...t,
					book: t.book ? { ...t.book, observedAtMs: Date.now() - 6000 } : null,
				})),
			};
			await save(staleInput);
			expect((await probe()).status).toBe(503);

			// Authentication must return without waiting behind a real table lock.
			await save(input());
			const locked = await db.$client.reserve();
			try {
				await locked`begin`;
				await locked`lock table poly_algorithm_controls in access exclusive mode`;
				const authStarted = Date.now();
				expect((await read(origin, OTHER)).status).toBe(401);
				expect(Date.now() - authStarted).toBeLessThan(500);
				const blockedStarted = Date.now();
				expect((await read(origin)).status).toBe(503);
				expect(Date.now() - blockedStarted).toBeLessThan(3500);
			} finally {
				await locked`rollback`;
				locked.release();
			}
			const sessions =
				await db.$client`select usename,count(*)::int as n from pg_stat_activity where datname=current_database() group by usename`;
			process.stdout.write(
				`${JSON.stringify({
					scenario: "passive-cutover",
					durationMs: Date.now() - started,
					appPids: [a.pid, b.pid],
					workerPid: worker.pid,
					bootId: worker.bootId,
					forwarded,
					sessions,
				})}\n`,
			);
		} finally {
			router.closeAllConnections();
			await new Promise<void>((resolve) => router.close(() => resolve()));
		}
	}, 60000);
	it("refuses foreign endpoints, malformed input and delayed reads without planner authority", async () => {
		expect(() =>
			resolveRuntimeEndpoint({
				node: "poly",
				environment: "local",
				target: "app",
				origins: {},
			}),
		).toThrow("runtime_environment_invalid");
		expect(() =>
			resolveRuntimeEndpoint({
				node: "poly",
				environment: "candidate-a",
				target: "app",
				origins: {
					POLY_RUNTIME_APP_ORIGIN_CANDIDATE_A: "https://poly.cognidao.org",
				},
			}),
		).toThrow("runtime_endpoint_invalid");

		const nativeInput = input();
		const e = evaluateAlgorithm({
			definition: marketMakerDefinition,
			input: nativeInput,
			config,
			implementationRevision: SHA,
			assignmentId: assignment,
			correlationId: randomUUID(),
		});
		const snapshot = {
			protocolVersion: 1,
			service: "poly",
			node: "poly",
			environment: "candidate-a",
			buildSha: SHA,
			observedAtMs: Date.now(),
			controlRevision: 1,
			assignmentId: assignment,
			algorithmId: "poly.market-maker.two-sided",
			algorithmVersionId: e.lineage.algorithm_version_id,
			configHash: e.lineage.config_hash,
			inputSnapshotId: e.lineage.input_snapshot_id,
			inputContractVersion: "market-maker-facts-v2",
			configSchemaVersion: "market-maker-config-v5",
			plannerDigest: "46037dc0cb10916235b0bf6daabd09145b240b58",
			config,
			input: nativeInput,
		};
		expect(
			validateRuntimeSnapshot(snapshot, "candidate-a", Date.now()).input
				.conditionId,
		).toBe("0xc0ffee");
		for (const invalid of [
			{ ...snapshot, protocolVersion: 2 },
			{ ...snapshot, environment: "production" },
			{ ...snapshot, plannerDigest: "f".repeat(40) },
			{ ...snapshot, configHash: `sha256:${"0".repeat(64)}` },
			{ ...snapshot, inputSnapshotId: `sha256:${"0".repeat(64)}` },
			{ ...snapshot, controlRevision: 2 },
			{ ...snapshot, input: { ...nativeInput, account: null } },
			{
				...snapshot,
				input: {
					...nativeInput,
					tokens: [{ ...nativeInput.tokens[0], book: { bestBid: "invalid" } }],
				},
			},
		])
			expect(() =>
				validateRuntimeSnapshot(invalid, "candidate-a", Date.now()),
			).toThrow();
		expect(() =>
			validateRuntimeSnapshot(snapshot, "candidate-a", Date.now() + 6000),
		).toThrow("runtime_snapshot_stale");
		const revoked = new AbortController();
		const delayed = createPassivePlanner({
			environment: "candidate-a",
			buildSha: SHA,
			now: Date.now,
			readSnapshot: async () => {
				await Promise.resolve();
				revoked.abort();
				return snapshot;
			},
		});
		await expect(delayed.probe(revoked.signal)).rejects.toThrow();
		let reads = 0;
		const planner = createPassivePlanner({
			environment: "candidate-a",
			buildSha: SHA,
			now: Date.now,
			readSnapshot: async () => {
				reads++;
				return {};
			},
		});
		expect(() => planner.dispatch()).toThrow("passive_dispatch_refused");
		await expect(planner.probe(new AbortController().signal)).rejects.toThrow();
		expect(reads).toBe(1);
		const controller = new AbortController();
		controller.abort();
		await expect(planner.probe(controller.signal)).rejects.toThrow();
		expect(reads).toBe(1);
	});
});
