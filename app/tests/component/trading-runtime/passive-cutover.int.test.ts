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
	hashCanonical,
	type MarketMakerInput,
	marketMakerDefinition,
	resolveMarketMakerEntryConfig,
	resolveRuntimeEndpoint,
	validateRuntimeSnapshot,
} from "@cogni/poly-trading-runtime";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import pino from "pino";
import { afterAll, describe, expect, it } from "vitest";
import { createMarketMakerRuntime } from "@/features/algorithms/market-maker/runtime";
import { effectiveSlotMarketCapUsd } from "@/features/algorithms/market-maker/runtime/lane/risk";
import { qualificationFixtures } from "@/features/deploy-qualification/fixtures";
import { createOrderLedger } from "@/features/trading/order-ledger";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const TOKEN = "a".repeat(64),
	PROBE = "b".repeat(64),
	OTHER = "c".repeat(64);
const children: ChildProcess[] = [];
const terminalEvents: Array<Record<string, unknown>> = [];
const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const db = getSeedDb();
const account = qualificationFixtures["candidate-a"].accountId,
	user = qualificationFixtures["candidate-a"].ownerId;
let previousWallet: string | null | undefined;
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
const baseConfig = resolveMarketMakerEntryConfig(
	policy.config,
	policy.market,
	1,
	"paper",
);
if (!baseConfig) throw new Error("invalid test config");
const config = { ...baseConfig, marketCapUsd: 30 };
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
	const nativeConfig = {
		...baseConfig,
		marketCapUsd: effectiveSlotMarketCapUsd({
			configuredMarketCapUsd: 100,
			maxOpenCostUsd: 100,
			openCostUsd: 70,
			targetLiveSlots: 1,
		}),
	};
	expect(nativeConfig.marketCapUsd).toBe(30);
	const native = createMarketMakerRuntime({
		assignment: {
			assignmentId: assignment,
			billingAccountId: account,
			createdByUserId: user,
			conditionId: value.conditionId,
			tokens: value.tokens.map((t) => ({
				tokenId: t.tokenId,
				outcome: t.outcome,
			})),
			config: nativeConfig,
		},
		targetId: "native",
		implementationRevision: SHA,
		plannerDigest: "46037dc0cb10916235b0bf6daabd09145b240b58",
		facts: {
			current: () => ({
				conditionId: value.conditionId,
				tokens: value.tokens,
				game: value.game,
			}),
			subscribe: () => () => {},
			stop() {},
		},
		readMarketExposure: async () => [],
		now: Date.now,
	});
	await native.refreshAccount();
	const d = await native.decide({
		nowMs: value.nowMs,
		correlationId: randomUUID(),
		trigger: { reason: "book_change", observedAtMs: value.nowMs },
		ownOrders: [],
	});
	expect(d.record.effective_config).toEqual(nativeConfig);
	const ledger = createOrderLedger({
		db,
		hotDb: db,
		readDb: db,
		appDb: db,
		logger: pino({ enabled: false }),
		resolveExecutionMode: async () => "paper",
	});
	await ledger.writeDecisionBatch([
		{
			tenant: { billing_account_id: account, created_by_user_id: user },
			mode: "paper",
			input_snapshot: d.inputSnapshot,
			decision: {
				target_id: randomUUID(),
				fill_id: randomUUID(),
				outcome: "skipped",
				reason: d.reason,
				intent: { ...d.record, condition_id: value.conditionId },
				receipt: null,
				decided_at: new Date(),
				lineage: d.lineage,
			},
		},
	]);
	const [timing] =
		await db.$client`select d.id,d.decided_at, (d.decided_at>=c.updated_at) as control_current, (d.decided_at>=now()-interval '5 seconds') as fresh, extract(epoch from (now()-d.decided_at))*1000 as age_ms, extract(epoch from now())*1000-${Date.now()}::bigint as db_minus_js_ms from poly_copy_trade_decisions d join poly_algorithm_controls c on c.billing_account_id=d.billing_account_id and c.environment='candidate-a' and c.algorithm_id=d.algorithm_id where d.billing_account_id=${account} and d.correlation_id=${d.lineage.correlation_id}`;
	return {
		lineage: d.lineage,
		decisionId: timing?.id,
		decidedAtMs: new Date(timing?.decided_at).getTime(),
		runInputHash: d.record.run_input_hash,
		timing,
	};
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
				"--require",
				"tsx/cjs",
			],
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				TSX_TSCONFIG_PATH: path.join(ROOT, "tsconfig.base.json"),
				NODE_ENV: "development",
				PINO_LOG_LEVEL: "info",
				LOG_FORMAT: "json",
				...env,
			},
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		},
	);
	children.push(child);
	let stdout = "";
	child.stdout?.on("data", (chunk) => {
		stdout += String(chunk);
		let lineEnd = stdout.indexOf("\n");
		while (lineEnd >= 0) {
			const line = stdout.slice(0, lineEnd);
			stdout = stdout.slice(lineEnd + 1);
			try {
				const record = JSON.parse(line);
				if (record.event === "runtime.snapshot.complete")
					terminalEvents.push(record);
			} catch {}
			lineEnd = stdout.indexOf("\n");
		}
	});
	let output = "";
	child.stderr?.on("data", (b) => {
		if (output.length < 4096)
			output += String(b).slice(0, 4096 - output.length);
	});
	const safeFailure = (record?: unknown) => {
		if (
			record &&
			typeof record === "object" &&
			"code" in record &&
			"errorClass" in record
		) {
			const code = /^(ERR_[A-Z_]{1,60}|FIXTURE_STARTUP_FAILED)$/.test(
				String(record.code),
			)
				? String(record.code)
				: "FIXTURE_STARTUP_FAILED";
			const name = [
				"Error",
				"SyntaxError",
				"TypeError",
				"ReferenceError",
				"RangeError",
			].includes(String(record.errorClass))
				? String(record.errorClass)
				: "Error";
			return `${name} [${code}]: isolated_child_startup_failed`;
		}
		const errorClass =
			output.match(
				/\b(?:SyntaxError|TypeError|ReferenceError|RangeError|Error)\b/,
			)?.[0] ?? "Error";
		const code =
			output.match(/\bERR_[A-Z_]{1,60}\b/)?.[0] ?? "FIXTURE_STARTUP_FAILED";
		return `${errorClass} [${code}]: isolated_child_startup_failed`;
	};
	return await new Promise<{ port: number; pid: number; bootId?: string }>(
		(resolve, reject) => {
			const timer = setTimeout(
				() =>
					reject(new Error(`isolated_child_startup_timeout: ${safeFailure()}`)),
				15000,
			);
			child.once("message", (value) => {
				clearTimeout(timer);
				if (
					value &&
					typeof value === "object" &&
					"type" in value &&
					value.type === "fixture_error"
				) {
					reject(new Error(safeFailure(value)));
					return;
				}
				resolve(value as { port: number; pid: number; bootId?: string });
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`isolated_child_exit_${code}: ${safeFailure()}`));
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
	if (previousWallet !== undefined)
		await db.$client`update users set wallet_address=${previousWallet} where id=${user}`;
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
		const previous =
			await db.$client`select wallet_address from users where id=${user}`;
		previousWallet = previous[0]?.wallet_address;
		await db.$client`insert into users (id,wallet_address) values (${user},null) on conflict(id) do update set wallet_address=null`;
		await db.$client`insert into billing_accounts (id,owner_user_id,balance_credits) values (${account},${user},0) on conflict(id) do nothing`;
		await db.$client`insert into poly_wallet_connections (billing_account_id,created_by_user_id,kind,address,paper_seed_usdc,custodial_consent_accepted_at,custodial_consent_actor_kind,custodial_consent_actor_id) values (${account},${user},'paper',${`0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`},100,now(),'agent',${user})`;
		const initialFills =
			await db.$client`select count(*)::int as n from poly_copy_trade_fills where billing_account_id=${account}`;
		await db.$client`insert into poly_algorithm_controls (billing_account_id,environment,algorithm_id,desired_enabled,revision,config,risk_start) values (${account},'candidate-a','poly.market-maker.two-sided',1,1,${JSON.stringify(policy)}::jsonb,now())`;
		const appEnv = {
			DATABASE_URL: process.env.DATABASE_URL ?? "",
			DATABASE_SERVICE_URL: process.env.DATABASE_SERVICE_URL ?? "",
			APP_ENV: "test",
			COGNI_REPO_PATH: ROOT,
			DEPLOY_ENVIRONMENT: "candidate-a",
			APP_BUILD_SHA: SHA,
			POLY_RUNTIME_READ_TOKEN: TOKEN,
			POLY_RUNTIME_READ_CONTROL_IDS_CANDIDATE_A: account,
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
			res.writeHead(response.status, Object.fromEntries(response.headers));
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
			const nativeApp = children.find((child) => child.pid === a.pid);
			if (!nativeApp) throw new Error("app missing");
			const stalled = new Promise<{ status: number; bodyCancelled: boolean }>(
				(resolve) =>
					nativeApp.once("message", (value) =>
						resolve(value as { status: number; bodyCancelled: boolean }),
					),
			);
			nativeApp.send({ op: "unfinished" });
			const cancelled = await stalled;
			expect(cancelled.status).toBe(503);
			expect(cancelled.bodyCancelled).toBe(true);
			const initialInput = input();
			const first = await save(initialInput);
			const direct = await read(origin);
			const directText = await direct.text();
			const requestId = direct.headers.get("x-request-id");
			expect(
				direct.status,
				JSON.stringify({ response: directText, sqlTiming: first.timing }),
			).toBe(200);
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
			expect(p1.sourceRun.decisionId).toBe(first.decisionId);
			expect(p1.sourceRun.decidedAtMs).toBe(first.decidedAtMs);
			expect(p1.sourceRun.correlationId).toBe(first.lineage.correlation_id);
			expect(p1.sourceRun.inputHash).toBe(first.runInputHash);
			expect(p1.accountId).toBe(account);
			expect(p1.executionMode).toBe("paper");
			expect(p1.sourceRun.implementationRevision).toBe(SHA);
			expect(p1.inputContractVersion).toBe("market-maker-facts-v2");
			expect(p1.configSchemaVersion).toBe("market-maker-config-v5");
			expect(p1.sourceLineage).toEqual(first.lineage);
			expect(p1.replayCorrelationId).toBe(p1.evaluation.lineage.correlation_id);
			expect(p1.replayCorrelationId).not.toBe(p1.sourceRun.correlationId);
			expect(p1.sourceRun.trigger).toEqual({
				kind: "book_change",
				reason: "book_change",
				observedAtMs: initialInput.nowMs,
			});
			const repeated = await save({
				...initialInput,
				tokens: initialInput.tokens.map((token) => ({
					...token,
					book: token.book
						? { ...token.book, observedAtMs: token.book.observedAtMs + 1 }
						: null,
				})),
			});
			expect(repeated.lineage.input_snapshot_id).toBe(
				first.lineage.input_snapshot_id,
			);
			expect(repeated.lineage.correlation_id).not.toBe(
				first.lineage.correlation_id,
			);
			const repeatedResponse = await probe();
			expect(repeatedResponse.status).toBe(200);
			const repeatedProof = await repeatedResponse.json();
			expect(repeatedProof.snapshotId).toBe(p1.snapshotId);
			expect(repeatedProof.sourceRun.decisionId).toBe(repeated.decisionId);
			expect(repeatedProof.sourceRun.decisionId).not.toBe(
				p1.sourceRun.decisionId,
			);
			expect(repeatedProof.sourceRun.correlationId).toBe(
				repeated.lineage.correlation_id,
			);
			expect(repeatedProof.sourceLineage).toEqual(repeated.lineage);
			expect(repeatedProof.sourceRun.inputHash).not.toBe(
				p1.sourceRun.inputHash,
			);
			expect(repeatedProof.replayCorrelationId).not.toBe(
				p1.replayCorrelationId,
			);
			expect(repeatedProof.evaluation.decision).toEqual(p1.evaluation.decision);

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
			const third = await save(input());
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
			expect(before[0]?.n).toBe(initialFills[0]?.n);
			await db.$client`update users set wallet_address=${`0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`} where id=${user}`;
			expect((await probe()).status).toBe(503);
			await db.$client`update users set wallet_address=null where id=${user}`;
			await db.$client`update poly_copy_trade_decisions set mode='live' where billing_account_id=${account} and correlation_id=${third.lineage.correlation_id}`;
			expect((await probe()).status).toBe(503);
			await db.$client`update poly_copy_trade_decisions set mode='paper' where billing_account_id=${account} and correlation_id=${third.lineage.correlation_id}`;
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

				expect((await read(origin, OTHER)).status).toBe(401);
				// The table lock stays held until the 401 arrives; scheduling speed is irrelevant.
				const blocked = await read(origin);
				expect(blocked.status).toBe(503);
				expect(["runtime_deadline_exceeded", "runtime_db_timeout"]).toContain(
					(await blocked.json()).error,
				);
			} finally {
				await locked`rollback`;
				locked.release();
			}
			expect(
				terminalEvents.some(
					(event) =>
						event.reqId === requestId &&
						event.status === 200 &&
						event.errorCode === "none" &&
						event.sourceDecisionId === first.decisionId &&
						event.sourceCorrelationId === first.lineage.correlation_id,
				),
			).toBe(true);
			expect(
				terminalEvents.some(
					(event) => event.errorCode === "runtime_auth_invalid",
				),
			).toBe(true);
			expect(
				terminalEvents.some(
					(event) =>
						event.errorCode === "runtime_deadline_exceeded" &&
						event.stage === "body",
				),
			).toBe(true);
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
					terminalEvents: terminalEvents.length,
					sqlTiming: first.timing,
					sameSnapshotRuns: [p1.sourceRun, repeatedProof.sourceRun],
					sharedSnapshotId: p1.snapshotId,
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
			observedAtMs: nativeInput.nowMs,
			controlRevision: 1,
			accountId: account,
			executionMode: "paper",
			codeVersion: marketMakerDefinition.codeVersion,
			sourceRun: {
				decisionId: randomUUID(),
				correlationId: e.lineage.correlation_id,
				decidedAtMs: nativeInput.nowMs,
				implementationRevision: SHA,
				inputHash: hashCanonical(nativeInput),
				trigger: {
					kind: "book_change",
					reason: "book_change",
					observedAtMs: nativeInput.nowMs,
				},
			},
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
		const futureBookInput = {
			...nativeInput,
			tokens: nativeInput.tokens.map((token) => ({
				...token,
				book: token.book
					? { ...token.book, observedAtMs: nativeInput.nowMs + 1001 }
					: null,
			})),
		};
		for (const invalid of [
			{ ...snapshot, protocolVersion: 2 },
			{
				...snapshot,
				input: futureBookInput,
				sourceRun: {
					...snapshot.sourceRun,
					inputHash: hashCanonical(futureBookInput),
				},
			},
			{ ...snapshot, environment: "production" },
			{ ...snapshot, plannerDigest: "f".repeat(40) },
			{ ...snapshot, configHash: `sha256:${"0".repeat(64)}` },
			{ ...snapshot, inputSnapshotId: `sha256:${"0".repeat(64)}` },
			{ ...snapshot, controlRevision: 2 },
			{ ...snapshot, sourceRun: { ...snapshot.sourceRun, correlationId: "" } },
			{
				...snapshot,
				sourceRun: { ...snapshot.sourceRun, decisionId: "not-an-id" },
			},
			{
				...snapshot,
				sourceRun: {
					...snapshot.sourceRun,
					implementationRevision: "f".repeat(40),
				},
			},
			{ ...snapshot, sourceRun: { ...snapshot.sourceRun, decidedAtMs: NaN } },
			{
				...snapshot,
				sourceRun: {
					...snapshot.sourceRun,
					decidedAtMs: snapshot.observedAtMs + 1,
				},
			},
			{
				...snapshot,
				sourceRun: {
					...snapshot.sourceRun,
					trigger: {
						...snapshot.sourceRun.trigger,
						observedAtMs: Date.now() + 10000,
					},
				},
			},
			{ ...snapshot, input: { ...nativeInput, nowMs: nativeInput.nowMs + 1 } },
			{
				...snapshot,
				input: {
					...nativeInput,
					tokens: nativeInput.tokens.map((t) => ({
						...t,
						book: t.book
							? { ...t.book, observedAtMs: t.book.observedAtMs + 1 }
							: null,
					})),
				},
			},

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
		expect(() => validateRuntimeSnapshot(snapshot, "candidate-a", NaN)).toThrow(
			"runtime_clock_invalid",
		);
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
