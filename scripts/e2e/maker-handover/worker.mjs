// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// One process per election. Only the private PostgreSQL socket and marker
// files are shared. Live ledger rows are synthetic and use the same fake venue.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createJobLeaderLockSession } from "@/adapters/server/db/job-leader-lock.client";
import { startJobLeaderElector } from "@/bootstrap/jobs/job-leader-elector";
import { startMarketMakerQuoteJob } from "@/bootstrap/jobs/market-maker-quote.job";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	createMakerRuntimeStateStore,
	recoverRejectedMakerMarket,
	startMakerControlRuntime,
	startMarketMakerLane,
} from "@/features/algorithms/market-maker/runtime";
import { measureMarketMakerRisk } from "@/features/algorithms/market-maker/runtime/lane/risk";
import { createMakerControlStore } from "@/features/algorithms/market-maker/runtime/maker-control-store";
import { createMakerWriter } from "@/features/algorithms/market-maker/runtime/maker-writer";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

const [stage, host, sha, scenario] = process.argv.slice(2);
assert(host.startsWith(process.cwd() + "/.context/tmp/maker."));
const sql = postgres({
	host,
	onnotice: () => {},
	database: "postgres",
	username: "sim",
	max: 5,
	connect_timeout: 2,
});
const db = drizzle(sql);
const key = {
	billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
	environment: "local",
	algorithmId: "poly.market-maker.two-sided",
};
const conditionId = "0x" + "a".repeat(64),
	tokens = [
		{ tokenId: "1001", outcome: "Cavaliers" },
		{ tokenId: "1002", outcome: "Heat" },
	];
const validId = "0x" + "d".repeat(64);
const witnessId = "0x" + "e".repeat(64);
const unknownId = "0x" + "f".repeat(64);
const terminalResting = scenario === "terminal-resting";
const simulatedMode = [
	"terminal-resting",
	"unknown",
	"pending-off",
	"failed-gamma",
	"cancel-timeout",
].includes(scenario)
	? "live"
	: "paper";
const identity = {
	...key,
	conditionId,
	controlRevision: 1,
	configHash: "b".repeat(64),
	plannerDigest: "c".repeat(64),
};
const trace = (name, data = {}) =>
	console.log(
		JSON.stringify({ at: Date.now(), stage, pid: process.pid, name, ...data }),
	);
const signal = (s) => writeFileSync(host + "/" + s, String(process.pid));
const until = async (check, label, timeout = 33000) => {
	const t = Date.now();
	while (!(await check())) {
		if (Date.now() - t > timeout) throw Error("timeout " + stage + " " + label);
		await wait(15);
	}
};
const seen = (s) => existsSync(host + "/" + s);
const events = [];
const logger = {
	child() {
		return this;
	},
	debug() {},
	info(row) {
		events.push(row);
		if (
			row.phase === "synchronized" ||
			row.phase === "admitted" ||
			row.event?.startsWith("jobs.")
		)
			trace("log", row);
	},
	warn(row) {
		trace("warn", row);
	},
	error(row) {
		trace("error", row);
	},
};
async function setup() {
	const dir = "app/src/adapters/server/db/migrations/";
	const snapshot = JSON.parse(
		readFileSync(dir + "meta/0130_snapshot.json", "utf8"),
	);
	for (const name of [
		"poly_copy_trade_fills",
		"poly_copy_trade_decisions",
		"poly_algorithm_input_snapshots",
	]) {
		const t = snapshot.tables["public." + name];
		const cols = Object.values(t.columns).map(
			(c) =>
				'"' +
				c.name +
				'" ' +
				c.type +
				(c.notNull ? " not null" : "") +
				(c.primaryKey ? " primary key" : "") +
				(c.default != null ? " default " + c.default : ""),
		);
		for (const p of Object.values(t.compositePrimaryKeys))
			cols.push("primary key (" + p.columns.join(",") + ")");
		await sql.unsafe("create table " + name + " (" + cols.join(",") + ")");
		for (const i of Object.values(t.indexes).filter((i) => i.isUnique))
			await sql.unsafe(
				"create unique index " +
					i.name +
					" on " +
					name +
					" (" +
					i.columns
						.map((c) =>
							c.isExpression ? "(" + c.expression + ")" : c.expression,
						)
						.join(",") +
					")" +
					(i.where ? " where " + i.where : ""),
			);
	}
	await sql.unsafe(
		"create table billing_accounts(id text,owner_user_id text); create function agent_has_scope(text,text) returns boolean language sql as 'select false'; create function ledger_reject_mutation() returns trigger language plpgsql as 'begin raise exception ''immutable''; end';",
	);
	for (const n of [
		"0115",
		"0116",
		"0124",
		"0126",
		"0127",
		"0128",
		"0129",
		"0130",
	]) {
		const path =
			dir + readdirSync(dir).find((s) => s.startsWith(n) && s.endsWith(".sql"));
		await sql.unsafe(readFileSync(path, "utf8"));
	}
	await sql`insert into poly_algorithm_controls (billing_account_id,environment,algorithm_id,desired_enabled,config,risk_start) values (${key.billingAccountId},${key.environment},${key.algorithmId},1,'{}',now())`;
	await sql`create table sim_orders(id text primary key,receipt jsonb,token text,created_by text)`;
	await sql`create table sim_events(stage text,name text,ts bigint)`;
}
async function main() {
	process.env.PGHOST = host;
	process.env.PGUSER = "sim";
	process.env.PGDATABASE = "postgres";
	if (stage === "A") await setup();
	if (scenario === "blocked") {
		assert.equal(stage, "A");
		const owner = createMakerWriter(db, key.environment, () => true);
		const controls = createMakerControlStore(db, db, owner.id);
		const claim = () =>
			owner.ownedControls(() => controls.listMakerControls(key.environment));
		const lock = await sql.reserve();
		const hold = async () => {
			await lock`begin`;
			await lock`select * from poly_algorithm_controls for update`;
		};
		const deadline = async (name, fn) => {
			await hold();
			const t = Date.now();
			try {
				await assert.rejects(fn(), (e) =>
					[e.code, e.cause?.code].includes("55P03"),
				);
				const elapsed = Date.now() - t;
				assert(elapsed >= 900 && elapsed < 4000);
				trace("lock_timeout", { operation: name, elapsed });
			} finally {
				await lock`rollback`;
			}
		};
		await deadline("claim", claim);
		assert.equal((await claim())[0].writerId, owner.id);
		const state = createMakerRuntimeStateStore(db, db, owner.id);
		const persist = () =>
			state.upsertCondition({
				...identity,
				phase: "spent",
				expiresAt: new Date(Date.now() + 3600000),
			});
		await deadline("condition", persist);
		await persist();
		const heartbeat = () =>
			controls.setObservation(key, {
				observedRevision: 1,
				leaderEpoch: 1,
				buildSha: sha,
				stopStatus: "ENABLED",
				observedAt: new Date(),
			});
		await deadline("heartbeat", heartbeat);
		await heartbeat();
		await deadline("risk", () =>
			controls.beginRiskCheck(
				key,
				1,
				"aaaaaaaa-1111-4444-aaaa-aaaaaaaaaaaa",
				50,
			),
		);
		await lock`begin`;
		await lock`lock table poly_maker_runtime_state in access exclusive mode`;
		const t = Date.now();
		await assert.rejects(state.loadState(identity), (e) =>
			[e.code, e.cause?.code].includes("55P03"),
		);
		trace("lock_timeout", { operation: "load", elapsed: Date.now() - t });
		await lock`rollback`;
		assert.equal((await state.loadState(identity))[0].phase, "spent");
		const readPool = postgres({
			host,
			database: "postgres",
			username: "sim",
			max: 1,
			connect_timeout: 2,
		});
		const only = await readPool.reserve();
		let calls = 0;
		const readDb = {
			$client: {
				begin: (...args) => {
					calls++;
					return readPool.begin(...args);
				},
			},
		};
		const queued = createMakerRuntimeStateStore(db, readDb, owner.id);
		for (let n = 0; n < 2; n++)
			await assert.rejects(queued.loadState(identity), { code: "57014" });
		assert.equal(calls, 1);
		const retry = queued.loadState(identity);
		only.release();
		assert.equal((await retry)[0].phase, "spent");
		assert.equal(calls, 1);
		trace("queued_recovery", { timeouts: 2, queries: calls });
		await readPool.end();
		// A failed final write must not revive the last active or armed snapshot.
		const now = Date.now();
		const active = {
			...identity,
			phase: "active",
			armedAtMs: now - 1000,
			enteredAtMs: now,
			spentUntilMs: now + 60000,
			expiresAt: new Date(now + 60000),
		};
		await state.upsertCondition(active);
		await state.upsertCondition({
			...active,
			conditionId: unknownId,
			phase: "prepared",
			enteredAtMs: null,
		});
		await deadline("final_spent", persist);
		const [pendingSpend] =
			await sql`select pending from poly_maker_revocations`;
		assert.deepEqual(pendingSpend.pending, [conditionId]);
		await deadline("final_disarm", () =>
			state.upsertCondition({
				...active,
				conditionId: unknownId,
				phase: "disarmed",
				enteredAtMs: null,
			}),
		);
		lock.release();
		const successor = createMakerWriter(db, key.environment, () => true);
		await successor.ownedControls(() =>
			controls.listMakerControls(key.environment),
		);
		const recovered = await createMakerRuntimeStateStore(
			db,
			db,
			successor.id,
		).loadState(identity);
		assert.equal(
			recovered.find((r) => r.conditionId === conditionId)?.phase,
			"spent",
		);
		assert.equal(
			recovered.find((r) => r.conditionId === unknownId)?.armedAtMs,
			null,
		);
		await assert.rejects(
			state.upsertCondition(active),
			/maker_state_write_unconfirmed/,
		);
		trace("failed_transitions_quarantined", { rows: recovered.length });
		// In contrast, the same prepared evidence must survive a
		// successful drain even when its start passes during replacement.
		const cleanState = createMakerRuntimeStateStore(db, db, successor.id);
		await cleanState.upsertCondition({
			...active,
			phase: "prepared",
			conditionId: witnessId,
			enteredAtMs: null,
		});
		await successor.retire();
		const clean = createMakerWriter(db, key.environment, () => true);
		await clean.ownedControls(() =>
			controls.listMakerControls(key.environment),
		);
		const retained = (await cleanState.loadState(identity)).find(
			(r) => r.conditionId === witnessId,
		);
		assert.equal(retained?.phase, "prepared");
		assert.equal(retained.armedAtMs, now - 1000);
		await clean.retire();
		await owner.retire();
		return;
	}
	const delayed = scenario.startsWith("delayed-");
	const cancelTimeout = scenario === "cancel-timeout";
	const gammaFailure =
		(cancelTimeout || scenario === "failed-gamma") && stage === "B";
	const warmRisk = scenario === "warm-risk";
	let offset = 0,
		rejected = 0;
	const slotTest = scenario === "slots";
	let kickoff,
		confirmed = !slotTest,
		feeds = 0,
		tokenReads = 0;
	const riskTest = scenario.startsWith("risk-");
	let fault = false,
		tick,
		failures = 0,
		waiting = false,
		release,
		drained = false;
	const pause = async () => {
		waiting = true;
		trace("pause", { scenario });
		await new Promise((resolve) => {
			release = resolve;
		});
	};
	let heartbeat = false;
	let ledger,
		leader = false,
		runtime,
		writer,
		control,
		state,
		lane,
		stale,
		captured,
		seeded = false;
	let places = 0,
		cancels = 0,
		reads = [],
		decisions = 0,
		adopted = false,
		armed = false,
		job,
		wake,
		changed = false,
		enabled = false;
	let unknownJob,
		unknownRisk,
		errors = [],
		prev = [],
		riskReads = 0,
		standby = false,
		booted = false;
	const elector = startJobLeaderElector({
		logger,
		instanceId: stage + "-" + process.pid,
		...(scenario === "defaults"
			? {}
			: {
					retryIntervalMs: 75,
					heartbeatIntervalMs: 250,
					probeTimeoutMs: 1600,
				}),
		stopDrainTimeoutMs: 7500,
		createSession: async () => {
			const lock = await createJobLeaderLockSession({
				connectionString: "postgres:///postgres",
				applicationName: "sim-" + stage,
			});
			return {
				...lock,
				tryAcquire: async () => {
					const ok = await lock.tryAcquire();
					if (ok && leader) {
						heartbeat = true;
						trace("leader_heartbeat");
					}
					if (!ok && !standby) {
						standby = true;
						trace("standby");
						signal(stage + ".standby");
					}
					return ok;
				},
			};
		},
		startJobs() {
			leader = true;
			trace("leader");
			boot().catch((e) => {
				console.error(e);
				process.exit(1);
			});
		},
		async stopJobs() {
			leader = false;
			trace("drain");
			if (runtime) await runtime.stop("handover");
			assert(!captured || !captured());
			await writer.retire();
			trace("retired", { id: writer.id });
		},
	});
	async function boot() {
		writer = createMakerWriter(db, key.environment, () => leader);
		control = createMakerControlStore(db, db, writer.id);
		state = createMakerRuntimeStateStore(db, db, writer.id);
		const [claimed] = await writer.ownedControls(() =>
			control.listMakerControls(key.environment),
		);
		assert.equal(
			claimed.handoverUnconfirmed,
			scenario === "interrupted" && stage === "B",
		);
		stale = writer.id;
		trace("claimed", { writer: writer.id });
		if (stage === "A") {
			const now = Date.now();
			await state.upsertCondition({
				...identity,
				phase: "prepared",
				eventId: "evt",
				eventSlug: "nba-test",
				sportTag: "nba",
				requiresLivePeriod: false,
				startMs: now - 3000,
				endMs: now + 3600000,
				armedAtMs: now - 30000,
				tokens,
				expiresAt: new Date(now + 7200000),
			});
		}
		const saved = (await state.loadState(identity)).find(
			(r) => r.conditionId === conditionId,
		);
		if (cancelTimeout && stage === "C") {
			assert.equal(saved.phase, "spent");
			assert.deepEqual(await state.listActiveForRecovery(identity), []);
			assert.equal(
				(
					await sql`select id from sim_orders where receipt->>'status' != 'canceled'`
				).length,
				2,
			);
			trace("cancel_fenced", { phase: saved.phase, eligible: 0 });
			seeded = true;
			return;
		}
		seeded = true;
		assert.equal(
			saved.phase,
			stage === "A" || scenario === "interrupted" ? "prepared" : "active",
		);
		if (scenario === "crash" && stage !== "A") {
			const rows = await state.loadState(identity);
			if (stage === "B") {
				const valid = rows.find((r) => r.conditionId === validId);
				assert.equal(valid?.phase, "prepared");
				assert(valid.armedAtMs);
			}
			const priorWitness = rows.find((r) => r.conditionId === witnessId);
			assert.equal(priorWitness?.phase, "disarmed");
			assert.equal(priorWitness.armedAtMs, null);
			assert.equal(
				rows.find((r) => r.conditionId === unknownId)?.phase,
				"spent",
			);
			assert.deepEqual(await state.listActiveForRecovery(identity), [
				conditionId,
			]);
			const [queue] = await sql`select pending from poly_maker_revocations`;
			assert.deepEqual(queue.pending, []);
			trace("blocked_release_recovered", {
				active: conditionId,
				spent: unknownId,
			});
		}
		prev =
			await sql`select order_id,client_order_id from poly_copy_trade_fills where order_id is not null order by order_id`;
		ledger = createOrderLedger({
			db,
			hotDb: db,
			readDb: db,
			appDb: db,
			logger,
			resolveExecutionMode: async () => simulatedMode,
		});
		const executor = {
			async placeIntent(intent, fence) {
				try {
					assert(leader && elector.isLeader() && fence && fence());
					assert(!!runtime.capture(key.billingAccountId));
					const receipt = {
						order_id: "sim-" + stage + "-" + ++places,
						client_order_id: intent.client_order_id,
						status: "open",
						filled_size_usdc: 0,
						submitted_at: new Date().toISOString(),
					};
					await sql`insert into sim_orders values (${receipt.order_id},${JSON.stringify(receipt)}::jsonb,${intent.attributes.token_id},${stage})`;
					trace("place", {
						id: receipt.order_id,
						token: intent.attributes.token_id,
						price: intent.limit_price,
					});
					return receipt;
				} catch (e) {
					console.error(e);
					throw e;
				}
			},
			async getOrder(id) {
				reads.push(id);
				if (
					gammaFailure &&
					(await sql`select token from sim_orders where id=${id}`)[0]?.token ===
						"1001"
				)
					throw Object.assign(new Error("delayed settlement"), {
						name: "FillAccountingPendingError",
						orderId: id,
						venueStatus: "canceled",
						matchedShares: 2,
						limitPrice: 0.45,
					});
				if (stage === "B" && scenario === "pending-off" && !cancels) {
					throw Object.assign(new Error("delayed accounting"), {
						name: "FillAccountingPendingError",
						orderId: id,
						venueStatus: "partial",
						matchedShares: 2,
					});
				}
				if (
					stage === "B" &&
					scenario === "delayed-receipt" &&
					reads.length === 2
				) {
					await pause();
					throw new Error("transport failed during handover");
				}
				const [row] = await sql`select receipt from sim_orders where id=${id}`;
				assert(row);
				return { found: row.receipt };
			},
			async cancelOrderWithOutcome(id) {
				if (gammaFailure) {
					const [intent] =
						await sql`select pending from poly_maker_revocations`;
					assert.deepEqual(intent.pending, [conditionId]);
				}
				cancels++;
				trace("cancel", { id, changed });
				if (cancelTimeout && stage === "B") await pause();
				if (
					!changed &&
					!gammaFailure &&
					!warmRisk &&
					!riskTest &&
					scenario !== "pending-off"
				)
					throw Error("unexpected cancel");
				await sql`update sim_orders set receipt=receipt||'{"status":"canceled"}'::jsonb where id=${id}`;
				return { status: "canceled", order_id: id };
			},
		};
		const venue = {
			placeOrder: (intent, fence) =>
				runtime.place(key.billingAccountId, executor, intent, fence),
			getOrder: executor.getOrder,
			cancelOrder: executor.cancelOrderWithOutcome,
		};
		runtime = startMakerControlRuntime({
			environment: key.environment,
			leaderEpoch: 1,
			buildSha: sha,
			current: () => leader,
			emit: (fields) => {
				events.push(fields);
				if (fields.phase || fields.event?.includes("dispatch"))
					trace("control", fields);
			},
			store: {
				...control,
				listMakerControls: () =>
					writer.ownedControls(() =>
						control.listMakerControls(key.environment),
					),
			},
			ledger,
			stateStore: state,
			plannerDigest: identity.plannerDigest,
			deriveConfigHash: () => identity.configHash,
			resolveVenue: async () => simulatedMode,
			executor: async () => executor,
		});
		runtime.setObserver(async (row) => {
			booted = true;
			trace("observer", { prior: row.priorStopStatus, rev: row.revision });
			const market = {
				conditionId,
				eventId: saved.eventId,
				eventSlug: saved.eventSlug,
				sportTag: "nba",
				sportsMarketType: "moneyline",
				outcomeCount: 2,
				liquidityUsd: 100000,
				volumeUsd: 50000,
				bestBid: 0.48,
				bestAsk: 0.5,
				endDate: new Date(saved.endMs).toISOString(),
				tickSize: 0.01,
				acceptingOrders: true,
				closed: false,
				requiresLivePeriod: false,
				lifecyclePhase: "live",
				tokens,
				state: {
					startedAt: new Date(saved.startMs).toISOString(),
					ended: false,
					period: "LIVE",
				},
			};
			let metadataReady = stage !== "A";
			const makeFeed = (conditionId, tokens, market) => ({
				current: () => ({
					conditionId,
					tokens: tokens.map((t) => ({
						...t,
						book: {
							bestBid:
								t.tokenId === "1001"
									? changed
										? 0.39
										: 0.45
									: changed
										? 0.6
										: 0.54,
							bestAsk:
								t.tokenId === "1001"
									? changed
										? 0.4
										: 0.46
									: changed
										? 0.61
										: 0.55,
							bestBidShares: 100,
							bestAskShares: 100,
							observedAtMs: Date.now() - 50,
						},
						metadata: metadataReady
							? {
									tickSize: 0.01,
									minOrderShares: 5,
									minOrderUsdc: 1,
									feeRateBps: 0,
									negRisk: false,
									acceptingOrders: true,
									observedAtMs: Date.now() - 50,
								}
							: null,
					})),
					game: {
						ended: false,
						endedConfirmed: true,
						live: true,
						lifecyclePhase: "live",
						period: "LIVE",
						startedAtMs: saved.startMs,
						observedAtMs: Date.now() - 50,
					},
				}),
				gameObservation: () =>
					confirmed
						? { observedAtMs: Date.now(), market: gammaFailure ? null : market }
						: null,
				subscribeGame: (fn) => {
					if (slotTest && conditionId === identity.conditionId) kickoff = fn;
					return () => {};
				},
				subscribe(fn) {
					wake = fn;
					return () => {
						wake = null;
					};
				},
				refresh: async () => {
					if (!metadataReady) {
						wake?.(Date.now());
						assert.equal(places, 0);
						trace("book_before_metadata");
						await wait(10);
						metadataReady = true;
					}
				},
				stop() {},
				gameGapLimitMs: 20000,
			});
			lane = startMarketMakerLane({
				isCurrent: () => leader,
				readRisk: async () => {
					riskReads++;
					trace("read_risk");
					if (warmRisk && offset)
						return {
							nightStartMs: 0,
							nightLossUsd: 0,
							totalLossUsd: 51,
							openCostUsd: 0,
							unmarkedShares: 0,
						};
					if (scenario === "interrupted" && stage === "A") {
						signal("A.ready");
						await new Promise(() => {});
					}
					const groups = await ledger.readMakerAlgorithmExposureSince({
						billing_account_id: key.billingAccountId,
						created_by_user_id: "22222222-2222-4222-8222-222222222222",
						algorithm_id: key.algorithmId,
						since: new Date(0),
					});
					const reading = measureMarketMakerRisk({
						nightStartMs: 0,
						night: groups,
						total: groups,
						marks: [],
					});
					unknownRisk = reading.unidentifiedUsd;
					trace("risk", { groups: groups.length, ...reading });
					return reading;
				},
				lane: {
					lane: "local:r1",
					billingAccountId: key.billingAccountId,
					createdByUserId: "22222222-2222-4222-8222-222222222222",
					venue: simulatedMode,
					market: { kind: "first_live_nba_moneyline" },
					maxMarkets: warmRisk || scenario === "unknown" ? 2 : 1,
					risk: {
						canaryStartMs: 0,
						nightLossStopUsd: 50,
						lossBudgetUsd: 50,
						maxOpenCostUsd: 80,
					},
					config: {
						...DEFAULT_MARKET_MAKER_CONFIG,
						observationSlots: slotTest ? 1 : 6,
						...(scenario === "pre-dispatch"
							? { firstEntryWindowMs: 1000 }
							: {}),
					},
				},
				stateStore: warmRisk
					? {
							...state,
							loadState: async (...args) =>
								(await state.loadState(...args)).sort((a, b) =>
									a.conditionId.localeCompare(b.conditionId),
								),
						}
					: state,
				controlStore: {
					...control,
					async beginRiskCheck(...args) {
						if (fault && scenario === "risk-begin") {
							failures++;
							throw Error("begin unavailable");
						}
						return control.beginRiskCheck(...args);
					},
					async finishRiskCheck(...args) {
						if (fault && scenario === "risk-finish") {
							failures++;
							throw Error("finish unavailable");
						}
						return control.finishRiskCheck(...args);
					},
				},
				...(riskTest || warmRisk
					? {
							now: () => Date.now() + offset,
							setTimeout(fn, ms) {
								assert.equal(ms, 60000);
								tick = fn;
								return 0;
							},
						}
					: {}),
				controlRevision: 1,
				configHash: identity.configHash,
				plannerDigest: identity.plannerDigest,
				initialDesiredEnabled: true,
				cancelMarketOrders: async (id, legs, current, beforeCancel) => {
					if (gammaFailure) {
						try {
							await recoverRejectedMakerMarket({
								beforeCancel,
								ledger,
								billingAccountId: key.billingAccountId,
								mode: simulatedMode,
								conditionId: id,
								tokens: legs,
								current,
								executor,
								report: (fields) => trace("cleanup", fields),
							});
						} catch (e) {
							trace("cleanup_pending", { reason: e.message });
							rejected++;
							throw e;
						}
						throw new Error("unconfirmed accounting marked complete");
					}
					if (warmRisk && id === unknownId) {
						rejected++;
						return;
					}
					if (stage === "B" && scenario === "delayed-ledger") {
						const open = await ledger.findOpenForMakerMarket({
							billing_account_id: key.billingAccountId,
							created_by_user_id: "22222222-2222-4222-8222-222222222222",
							target_id: marketMakerTargetId(id),
							market_id: "prediction-market:polymarket:" + id,
							token_id: legs[0].tokenId,
						});
						assert.equal(open.length, 1);
						await pause();
						if (current && !current()) return;
					}
					cancels++;
					throw Error("orphan");
				},
				captureExecution: () => runtime.capture(key.billingAccountId),
				listUniverse: async () => ({
					markets: slotTest
						? [
								{
									...market,
									conditionId: unknownId,
									eventId: "evt2",
									eventSlug: "nba-other",
									state: {
										...market.state,
										startedAt: new Date(Date.now() + 30000).toISOString(),
										period: null,
									},
								},
							]
						: [market],
					truncatedByType: {},
					pageCapRows: 2500,
				}),
				listGameMarkets: async () => [],
				readConditionTokens: async (id) => {
					if (warmRisk && stage === "B" && id === unknownId) await pause();
					if (slotTest && id === unknownId) {
						tokenReads++;
						await until(() => enabled && kickoff, "control before kickoff");
						confirmed = true;
						kickoff();
						await until(() => job, "admission during token read");
						trace("kickoff_during_token_read", { id, feeds });
					}
					if (stage === "B" && delayed && scenario !== "delayed-receipt") {
						if (scenario === "delayed-token") await pause();
						return null;
					}
					return tokens;
				},
				createFeed: (assignment) => {
					feeds++;
					return makeFeed(assignment.conditionId, assignment.tokens, {
						...market,
						conditionId: assignment.conditionId,
						eventId: assignment.conditionId === unknownId ? "evt2" : "evt",
						eventSlug:
							assignment.conditionId === unknownId ? "nba-other" : "nba-test",
					});
				},
				startJob(assignment, facts, initialBatch, options) {
					if (scenario === "pre-dispatch" && stage === "A") {
						signal("A.ready");
						return { state: () => "resting", stop: async () => {} };
					}
					adopted = !!options?.adoptRestingOrders;
					armed = !!initialBatch;
					trace("job", { adopted, armed });
					const session = startMarketMakerQuoteJob({
						assignment,
						facts,
						initialBatch,
						...options,
						ledger,
						venue,
						executionMode: simulatedMode,
						implementationRevision: sha,
						plannerDigest: identity.plannerDigest,
						logger,
						decisionWriter: {
							async write(row) {
								try {
									await ledger.writeDecisionBatch([row]);
									if (row.decision) {
										decisions++;
										trace("decision", {
											changed,
											outcome: row.decision.outcome,
											reason: row.decision.reason,
										});
										await sql`insert into sim_events values (${stage},'decision',${Date.now()})`;
									}
								} catch (e) {
									errors.push(e);
									console.error(e);
									throw e;
								}
							},
						},
					});
					if (assignment.conditionId === unknownId) unknownJob = session;
					else job = session;
					return session;
				},
				logger,
				selectEveryMs: 60000,
			});

			return {
				enable: async (rev) => {
					trace("enable", { rev });
					enabled = true;
					await lane.setExecution(true, "cancel_orders", rev);
				},
				disable: (mode, rev) => lane.setExecution(false, mode, rev),
				stop: (mode) => {
					trace("observer_stop", { mode });
					return lane.stop(mode).finally(() => {
						drained = true;
					});
				},
			};
		});
	}
	await until(() => seeded, "boot");
	if (stage !== "A") assert(standby);
	if (cancelTimeout && stage === "C") {
		await elector.stop();
		return;
	}
	if (cancelTimeout && stage === "B") {
		await until(() => waiting, "cancel in flight");
		signal("B.ready");
		await until(
			() => seen("A.checked") && seen("C.standby"),
			"successor waiting",
		);
		void elector.stop().catch(() => {});
		await until(() => !leader, "demotion");
		await wait(5100);
		assert(!drained && cancels > 0 && places === 0);
		trace("cancel_outstanding", { cancels, drained });
		process.exit(0);
	}
	if (gammaFailure) {
		await until(() => rejected || job, "warm Gamma verdict");
		assert(!job, "a cached game cannot replace the failed latest Gamma read");
		assert.equal(rejected, 1);
		assert.equal(places, 0);
		assert.equal(cancels, 2);
		const [row] =
			await sql`select attributes->'fill_accounting_pending' as marker, order_id from poly_copy_trade_fills where attributes->>'token_id'='1001'`;
		assert.equal(row.marker.matchedShares, 2);
		assert.equal(row.marker.orderId, row.order_id);
		assert(row.marker.nonRestingObservedAtMs);
		const groups = await ledger.readMakerAlgorithmExposureSince({
			billing_account_id: key.billingAccountId,
			created_by_user_id: "22222222-2222-4222-8222-222222222222",
			algorithm_id: key.algorithmId,
			since: new Date(0),
		});
		assert.equal(
			groups.reduce((a, g) => a + (g.unidentified_usdc ?? 0), 0),
			0.9,
		);
		trace("gamma_denied", { rejected, places, cancels, reserved: 0.9 });
		signal("B.ready");
		await until(() => seen("A.checked"), "writer fenced");
		await elector.stop();
		return;
	}
	if (warmRisk && stage === "B") {
		await until(
			() => waiting && job?.state() === "resting",
			"second validation paused",
		);
		signal("B.ready");
		await until(() => seen("A.checked"), "writer fenced");
		assert.equal(cancels, 0);
		assert(tick, "risk timer must run during warm validation");
		offset = 60001;
		const run = tick;
		tick = null;
		run();
		await until(
			() => cancels === 2 && tick,
			"risk halt before validation resumes",
		);
		release();
		await until(() => rejected === 1, "second market denied");
		assert(!unknownJob);
		assert.equal(places, 0);
		assert.equal(cancels, 2);
		trace("warm_risk_stop", { riskReads, cancels, rejected, places, offset });
		await elector.stop();
		return;
	}
	if (scenario === "pending-off" && stage === "B") {
		await until(
			async () =>
				(
					await sql`select 1 from poly_copy_trade_fills where attributes ? 'fill_accounting_pending'`
				).length > 0,
			"pending receipt",
		);
		signal("B.ready");
		await until(() => seen("A.checked"), "writer fenced");
		assert.equal(cancels, 0);
		await lane.setExecution(false, "cancel_orders", 1);
		const remaining =
			await sql`select id from sim_orders where receipt->>'status' != 'canceled'`;
		const pending =
			await sql`select 1 from poly_copy_trade_fills where attributes ? 'fill_accounting_pending'`;
		trace("pending_off", {
			cancels,
			places,
			remaining: remaining.length,
			pending: pending.length,
		});
		assert.equal(remaining.length, 0);
		assert.equal(pending.length, 1);
		assert.equal(cancels, 2);
		assert.equal(places, 0);
		await elector.stop();
		return;
	}
	if (delayed && stage === "B") {
		await until(() => waiting, "warm read");
		signal("B.ready");
		await until(
			() => seen("A.checked") && seen("C.standby"),
			"old fenced, next standby",
		);
		const stop = elector.stop();
		await until(() => !leader, "demotion");
		await wait(50);
		const early = drained;
		release();
		await stop;
		trace("warm_drain", { scenario, early, drained, cancels, places });
		assert(drained && !early);
		assert.equal(cancels, 0);
		assert.equal(places, 0);
		signal("B.checked");
		return;
	}
	if (scenario === "pre-dispatch") {
		if (stage === "A") {
			await until(() => seen("B.standby"), "standby before first dispatch");
			const [entry] = await state.loadState(identity);
			assert.equal(entry.phase, "active");
			await until(
				() => Date.now() > entry.enteredAtMs + 1000,
				"deadline elapsed",
			);
			assert.equal((await sql`select * from sim_orders`).length, 0);
			trace("crash_before_first_dispatch", { enteredAtMs: entry.enteredAtMs });
			process.exit(0);
		}
		await until(
			() => job?.state() === "stopped" || places > 0,
			"refuse unsent entry",
		);
		assert.equal(places, 0);
		assert.equal((await sql`select * from sim_orders`).length, 0);
		assert.equal(job.state(), "stopped");
		trace("late_entry_refused", { places });
		await elector.stop();
		return;
	}
	if (scenario === "interrupted") {
		if (stage === "A") {
			await until(() => seen("B.standby"), "overlap");
			const [c] =
				await sql`select maker_risk_check from poly_algorithm_controls`;
			assert(c.maker_risk_check?.token);
			trace("crash_during_risk", { pending: true });
			process.exit(0);
		}
		await until(
			() => events.some((e) => e.phase === "handover_unconfirmed"),
			"unconfirmed",
		);
		await wait(1100);
		assert(!runtime.capture(key.billingAccountId));
		assert(!enabled && !booted && !places && !decisions);
		const [o] = await sql`select stop_status from poly_algorithm_observations`;
		assert.equal(o.stop_status, "UNCONFIRMED");
		trace("fail_closed", {
			enabled,
			booted,
			decisions,
			places,
			status: o.stop_status,
		});
		await elector.stop();
		return;
	}
	await until(async () => {
		wake?.(Date.now());
		return (
			errors.length ||
			cancels ||
			(decisions > 0 && (stage === "A" ? places >= 2 : reads.length >= 2))
		);
	}, "decision");
	await wait(75);
	trace("status", {
		state: job?.state(),
		decisions,
		places,
		cancels,
		reads,
		adopted,
		enabled,
		riskReads,
	});
	assert(enabled && riskReads && job && decisions > 0 && !errors.length);
	captured = runtime.capture(key.billingAccountId);
	assert(captured?.());
	assert.equal(adopted, stage !== "A");
	assert.equal(armed, stage === "A");
	assert.equal(cancels, 0);
	assert.equal(places, stage === "A" ? 2 : 0);
	const rows =
		await sql`select order_id,client_order_id from poly_copy_trade_fills where status in ('open','partial')
    or (${terminalResting} and status='canceled' and attributes->>'token_id'='1001') order by order_id`;
	assert.equal(rows.length, 2);
	if (stage !== "A") {
		assert.deepEqual([...rows], [...prev]);
		assert.deepEqual(
			[...new Set(reads)].sort(),
			rows.map((x) => x.order_id),
		);
		assert(
			events.some((e) => e.phase === "synchronized" && e.orders_adopted === 2),
		);
	}
	const [obs] =
		await sql`select observed_revision,stop_status from poly_algorithm_observations`;
	assert.equal(obs.observed_revision, 1);
	assert.equal(obs.stop_status, "ENABLED");
	assert.equal((await state.loadState(identity))[0].phase, "active");
	trace("verified", {
		ids: rows.map((r) => r.order_id),
		rev: obs.observed_revision,
	});
	if ((scenario === "partial" || terminalResting) && stage !== "A") {
		const [fill] =
			await sql`select sum(shares) as shares,sum((attributes->>'filled_size_usdc')::numeric) as cost,count(*) filter(where shares>0)::int as contributors from poly_copy_trade_fills`;
		assert.equal(fill.contributors, 1);
		trace("partial", { shares: fill.shares, cost: fill.cost });
		assert.equal(+fill.shares, 2);
		assert.equal(+fill.cost, 0.9);
	}
	if (scenario === "unknown" && stage !== "A") {
		const [unresolved] =
			await sql`select order_id,status from poly_copy_trade_fills where client_order_id='unknown-client'`;
		trace("unknown_status", {
			unresolved,
			unknownRisk,
			isolated: unknownJob?.state(),
			healthy: job?.state(),
		});
		assert.equal(unknownRisk, 2.25);
		assert.equal(unknownJob?.state(), "blocked");
		assert.equal(job.state(), "resting");
		assert.equal(unresolved.status, stage === "B" ? "error" : "canceled");
		assert.equal(unresolved.order_id, null);
		if (stage === "C") {
			await sql`insert into poly_copy_trade_fills select (jsonb_populate_record(null::poly_copy_trade_fills,
				to_jsonb(f)||jsonb_build_object('fill_id','unresolved-'||n,'client_order_id','unresolved-'||n))).*
				from poly_copy_trade_fills f cross join generate_series(1,256) n where f.client_order_id='unknown-client'`;
			await assert.rejects(
				ledger.findOpenForMakerMarket({
					billing_account_id: key.billingAccountId,
					created_by_user_id: "22222222-2222-4222-8222-222222222222",
					target_id: marketMakerTargetId(unknownId),
					market_id: "prediction-market:polymarket:" + unknownId,
					token_id: "1001",
				}),
				/open_order_lookup_overflow/,
			);
			const groups = await ledger.readMakerAlgorithmExposureSince({
				billing_account_id: key.billingAccountId,
				created_by_user_id: "22222222-2222-4222-8222-222222222222",
				algorithm_id: key.algorithmId,
				since: new Date(0),
			});
			assert.equal(
				groups.find((g) => g.market_id.endsWith(unknownId)).unidentified_usdc,
				257 * 2.25,
			);
			trace("unknown_overflow", { count: 257, reserved: 257 * 2.25 });
		}
	}
	if (slotTest) {
		trace("observation_slots", { feeds, tokenReads });
		assert.equal(tokenReads, 1);
		assert.equal(feeds, 1);
		await elector.stop();
		return;
	}
	if (scenario === "accounting") {
		const [order] =
			await sql`select order_id,client_order_id,mode from poly_copy_trade_fills where attributes->>'token_id'='1001'`;
		const marker = {
			billingAccountId: key.billingAccountId,
			conditionId,
			tokenId: "1001",
			orderId: order.order_id,
			clientOrderId: order.client_order_id,
			mode: order.mode,
			matchedShares: 3,
			limitPrice: 0.45,
			firstPositiveAtMs: Date.now(),
			latestMatchedIncreaseAtMs: Date.now(),
		};
		const mark = async (fields) =>
			sql`update poly_copy_trade_fills set attributes=jsonb_set(attributes,'{fill_accounting_pending}',${JSON.stringify({ ...marker, ...fields })}::jsonb) where order_id=${order.order_id}`;
		const risk = async (since = new Date(0)) => {
			const groups = await ledger.readMakerAlgorithmExposureSince({
				billing_account_id: key.billingAccountId,
				created_by_user_id: "22222222-2222-4222-8222-222222222222",
				algorithm_id: key.algorithmId,
				since,
			});
			return measureMarketMakerRisk({
				nightStartMs: 0,
				night: groups,
				total: groups,
				marks: [],
			});
		};
		await mark({});
		const pending = await risk();
		trace("pending_accounting", pending);
		assert.equal(pending.openCostUsd, 1.35);
		assert.equal(pending.totalLossUsd, 0);
		await sql`update poly_copy_trade_fills set shares=1,price=0.44,attributes=attributes||'{"filled_size_usdc":0.44}'::jsonb where order_id=${order.order_id}`;
		const partial = await risk();
		trace("partial_accounting", partial);
		assert.equal(partial.openCostUsd, 1.34);
		assert.equal(partial.totalLossUsd, 0.44);
		const previousWindow = await risk(new Date(Date.now() + 1000));
		assert.equal(previousWindow.totalLossUsd, 0);
		assert.equal(previousWindow.openCostUsd, 0.9);
		for (const bad of [
			{ matchedShares: null },
			{ quantityConflict: true },
			{ matchedShares: 0.5 },
			{ limitPrice: null },
			{ limitPrice: 0.2 },
			{ tokenId: "1002" },
			{ padding: "x".repeat(4096) },
		]) {
			await mark(bad);
			await assert.rejects(risk(), /pending_accounting/);
		}
		await sql`update poly_copy_trade_fills set attributes=attributes-'fill_accounting_pending' where order_id=${order.order_id}`;
		assert.equal((await risk()).openCostUsd, 0.44);
		trace("accounting_resolved", { malformedRejected: 7 });
		await mark({});
		await sql`insert into poly_copy_trade_fills select (jsonb_populate_record(null::poly_copy_trade_fills,
			to_jsonb(f)||jsonb_build_object('order_id','overflow-'||n,'fill_id','overflow-'||n,'client_order_id','overflow-'||n,'status','canceled'))).*
			from poly_copy_trade_fills f cross join generate_series(1,2048) n where f.order_id=${order.order_id}`;
		await assert.rejects(risk(), /maker_exposure_group_overflow/);
		trace("pending_overflow", { groups: 2049 });
		await elector.stop();
		return;
	}
	if (riskTest) {
		fault = true;
		for (let n = 1; n <= 3; n++) {
			await until(() => tick, "tick scheduled");
			const run = tick;
			tick = null;
			run();
			await until(() => tick, "risk tick complete");
			assert.equal(failures, n);
			if (n < 3) assert.equal(cancels, 0);
		}
		const [row] =
			await sql`select maker_risk_check from poly_algorithm_controls`;
		assert.equal(!!row.maker_risk_check, scenario === "risk-finish");
		assert(runtime.capture(key.billingAccountId)?.());
		trace("risk_persistence_stop", {
			failures,
			cancels,
			places,
			marker: !!row.maker_risk_check,
		});
		assert.equal(cancels, 2);
		assert.equal(places, 2);
		fault = false;
		await elector.stop();
		return;
	}
	signal(stage + ".ready");
	if (stage === "C") {
		await until(() => seen("B.checked"), "post takeover");
		const gaps = [
			...(await sql`select stage,min(ts)-lag(max(ts)) over(order by stage) as decision_gap_ms from sim_events group by stage order by stage`),
		];
		trace("gaps", { rows: gaps });
		assert.equal(gaps.length, delayed ? 2 : 3);
		for (const gap of gaps.slice(1))
			assert(
				+gap.decision_gap_ms > 0 &&
					+gap.decision_gap_ms < (scenario === "defaults" ? 30000 : 10000),
			);
		if (scenario === "clean" || scenario === "defaults") {
			const prior = decisions;
			changed = true;
			trace("book_change", { bid: 0.39, ask: 0.4 });
			await until(() => {
				wake?.(Date.now());
				return cancels > 0 && decisions > prior;
			}, "book reaction");
			await until(() => places === 2, "replacement quotes");
			await wait(100);
			assert(!errors.length);
			assert.equal(cancels, 2);
			assert.equal(places, 2);
			const repriced =
				await sql`select attributes->>'token_id' as token,attributes->>'limit_price' as price from poly_copy_trade_fills where status='open' order by 1`;
			assert.deepEqual(
				repriced.map((r) => [r.token, +r.price]),
				[
					["1001", 0.39],
					["1002", 0.6],
				],
			);
			trace("book_response", { decisions, cancels, places });
		}
		await elector.stop();
	} else {
		const next = stage === "A" ? "B" : "C";
		await until(() => seen(next + ".standby"), "standby");
		if (stage === "A" && scenario === "defaults") {
			await until(() => heartbeat, "leader heartbeat", 15000);
			const [current] =
				await sql`select observed_at,stop_status from poly_algorithm_observations`;
			assert.equal(current.stop_status, "ENABLED");
			assert(Date.now() - new Date(current.observed_at).getTime() < 7000);
			assert.equal(job.state(), "resting");
			assert.equal(places, 2);
			assert.equal(cancels, 0);
			trace("heartbeat_while_standby", { decisions, places, cancels });
		}
		assert(elector.isLeader());
		assert(captured());
		if (stage === "A" && (warmRisk || scenario === "unknown")) {
			const [prior] = await state.loadState(identity);
			await state.upsertCondition({
				...prior,
				phase: "active",
				conditionId: unknownId,
				eventId: "evt2",
				eventSlug: "nba-other",
			});
		}
		if (stage === "A" && scenario === "unknown") {
			// A pending reservation with no response in a second market. The live
			// branch runs only against this private database and the fake venue.
			await sql`insert into poly_copy_trade_fills select (jsonb_populate_record(null::poly_copy_trade_fills,
    to_jsonb(f)||jsonb_build_object('target_id',${marketMakerTargetId(unknownId)}::text,'market_id',${"prediction-market:polymarket:" + unknownId}::text,
    'client_order_id','unknown-client','fill_id','unknown-fill','order_id',null,'status','pending','shares',null,'price',null,
    'attributes',jsonb_build_object('condition_id',${unknownId}::text,'token_id','1001','side','BUY','size_usdc',2.25,'limit_price',0.45)))).*
    from poly_copy_trade_fills f where order_id='sim-A-1'`;
			const exposure = async () =>
				ledger.readMakerAlgorithmExposureSince({
					billing_account_id: key.billingAccountId,
					created_by_user_id: "22222222-2222-4222-8222-222222222222",
					algorithm_id: key.algorithmId,
					since: new Date(),
				});
			const checkReservation = async () =>
				assert.equal(
					(await exposure()).reduce(
						(sum, g) => sum + (g.unidentified_usdc ?? 0),
						0,
					),
					2.25,
				);
			await checkReservation();
			await ledger.markError({
				client_order_id: "unknown-client",
				error: "lost_transport_response",
			});
			await checkReservation();
			// Pre-structured maker refusals must not bury an actual ambiguous
			// transport result, even across a page boundary or a risk reset.
			await sql`insert into poly_copy_trade_fills select (jsonb_populate_record(null::poly_copy_trade_fills,
				to_jsonb(f)||jsonb_build_object('fill_id','legacy-'||n,'client_order_id','legacy-'||n,
				'target_id',${marketMakerTargetId(conditionId)}::text,
                'market_id',${"prediction-market:polymarket:" + conditionId}::text,
                'observed_at','2026-12-14T01:00:00Z','created_at','2026-12-14T01:00:00Z','updated_at','2026-12-14T01:00:01Z',
				'attributes',f.attributes || jsonb_build_object('condition_id',${conditionId}::text) || '{"placement":"limit","quote_level":"0","error":"authorize_denied"}'::jsonb))).*
				from poly_copy_trade_fills f cross join generate_series(1,303) n where f.client_order_id='unknown-client'`;
			await checkReservation();
			const candidates = await ledger.listOpenOrPending({
				olderThanMs: 0,
				limit: 500,
			});
			assert(
				!candidates.some((row) => row.client_order_id.startsWith("legacy-")),
			);
			// A pre-upgrade batch may finish after a new writer comes online.
			await ledger.markReconcileAttempted(["legacy-4"]);
			await checkReservation();
			const missing = async () =>
				(
					await ledger.listMakerRecoveryPage({
						billingAccountId: key.billingAccountId,
						mode: "live",
					})
				).filter((row) => row.order_id === null);
			assert.deepEqual(
				(await missing()).map((row) => row.client_order_id),
				["unknown-client"],
			);
			// The same label after structured proofs, conflicting evidence, and
			// legacy timeouts are still uncertain. Keep their entire reservations.
			await sql`update poly_copy_trade_fills set created_at='2026-12-15T00:23:58Z' where fill_id='legacy-1'`;
			await sql`update poly_copy_trade_fills set shares=1 where fill_id='legacy-2'`;
			await sql`update poly_copy_trade_fills set attributes=attributes || '{"error":"timeout"}'::jsonb where fill_id='legacy-3'`;
			assert.equal((await missing()).length, 4);
			assert.equal(
				(await exposure()).reduce(
					(sum, g) => sum + (g.unidentified_usdc ?? 0),
					0,
				),
				9,
			);
			await sql`delete from poly_copy_trade_fills where client_order_id in ('legacy-1','legacy-2','legacy-3')`;
			trace("inject_unknown", { condition: unknownId, reserved: 2.25 });
		}
		if (stage === "B" && scenario === "unknown") {
			await sql`update poly_copy_trade_fills set status='canceled' where client_order_id='unknown-client'`;
		}
		if (stage === "A" && terminalResting) {
			const [order] =
				await sql`select order_id,client_order_id,mode from poly_copy_trade_fills where attributes->>'token_id'='1001'`;
			const at = Date.now();
			const marker = {
				billingAccountId: key.billingAccountId,
				conditionId,
				tokenId: "1001",
				orderId: order.order_id,
				clientOrderId: order.client_order_id,
				mode: order.mode,
				matchedShares: 2,
				limitPrice: 0.45,
				firstPositiveAtMs: at,
				latestMatchedIncreaseAtMs: at,
				nonRestingObservedAtMs: at - 1,
				restingObservedAtMs: at,
			};
			await sql`update poly_copy_trade_fills set status='canceled',shares=2,price=0.45,attributes=attributes||${JSON.stringify({ fill_accounting_pending: marker, filled_size_usdc: 0.9, realized_fill_source: "clob_associated_trades" })}::jsonb where order_id=${order.order_id}`;
			trace("terminal_resting", { order: order.order_id });
		}
		if (stage === "A" && (scenario === "partial" || terminalResting)) {
			// Match the provider's source for positive receipts in each execution mode.
			const partial = {
				status: "partial",
				filled_size_usdc: 0.9,
				total_shares: 2,
				fill_price: 0.45,
				fees_usdc: 0,
				attributes: {
					realizedFillSource:
						simulatedMode === "live"
							? "clob_associated_trades"
							: "paper_order_receipt",
				},
			};
			await sql`update sim_orders set receipt=receipt||${JSON.stringify(partial)}::jsonb where token='1001'`;
			trace("inject_partial", { token: "1001", shares: 2, cost: 0.9 });
		}
		if (stage === "A" && scenario === "crash") {
			// An unrelated active market must not resume if we lose the
			// process after committing a release but before its detail write.
			const [live] = await state.loadState(identity);
			assert.equal(live.phase, "active");
			await state.upsertCondition({ ...live, conditionId: unknownId });
			await state.upsertCondition({
				...live,
				conditionId: witnessId,
				phase: "prepared",
				enteredAtMs: null,
			});
			await state.upsertCondition({
				...live,
				conditionId: validId,
				phase: "prepared",
				enteredAtMs: null,
				eventId: "valid",
				eventSlug: "nba-valid",
			});
			const held = await sql.reserve();
			await held`begin`;
			await held`select * from poly_maker_runtime_state where condition_id = ${unknownId} for update`;
			await state.beginRelease(identity, unknownId);
			await assert.rejects(
				state.upsertCondition({
					...live,
					conditionId: unknownId,
					phase: "spent",
				}),
				(e) => [e.code, e.cause?.code].includes("55P03"),
			);
			// A disarm need not wait for the other market's snapshot retry.
			await state.beginRelease(identity, witnessId);
			const [queue] = await sql`select pending from poly_maker_revocations`;
			assert.deepEqual(queue.pending, [unknownId, witnessId]);
			const [witness] =
				await sql`select phase, armed_at_ms from poly_maker_runtime_state where condition_id = ${witnessId}`;
			assert.equal(witness.phase, "prepared");
			assert(witness.armed_at_ms);
			trace("queued_disarm_revoked", { conditionId: witnessId });
			trace("crash_with_blocked_release", {
				revoked: unknownId,
				preserved: conditionId,
			});

			const [c] =
				await sql`select maker_writer_id, maker_risk_check from poly_algorithm_controls`;
			assert.equal(c.maker_writer_id, stale);
			assert.equal(c.maker_risk_check, null);
			trace("crash_after_commit", { places, cancels });
			process.exit(0);
		}
		await elector.stop();
		assert(!elector.isLeader());
		await until(() => seen(next + ".ready"), "replacement");
		const [current] =
			await sql`select maker_writer_id from poly_algorithm_controls`;
		assert(current.maker_writer_id && current.maker_writer_id !== stale);
		await assert.rejects(
			state.upsertCondition({
				...identity,
				phase: "spent",
				expiresAt: new Date(Date.now() + 3600000),
			}),
			/maker_state_write_unconfirmed/,
		);
		await assert.rejects(
			control.setHaltState(key, {
				revision: 1,
				reason: "night_loss_stop",
				nightStartMs: 1,
				riskStartMs: 0,
				lossBudgetUsd: 50,
				nightLossStopUsd: 50,
			}),
			/maker_state_write_unconfirmed/,
		);
		assert(!captured());
		trace("stale_fenced", {
			successor: next,
			halt: true,
			lifecycle: true,
			capture: false,
		});
		signal(stage + ".checked");
	}
}
const timer = setTimeout(() => {
	console.error("timeout");
	process.exit(2);
}, 75000);
main()
	.then(async () => {
		await sql.end();
		clearTimeout(timer);
		process.exit(0);
	})
	.catch((e) => {
		console.error(e);
		process.exit(1);
	});
