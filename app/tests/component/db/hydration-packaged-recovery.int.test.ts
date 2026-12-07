// biome-ignore-all lint/style/noNonNullAssertion: assertions below establish disposable fixture presence
// biome-ignore-all lint/style/noProcessEnv: standalone process environment is the exercised contract
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Exercise the Docker COPY layout and real core migrator in a disposable database. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { expect, it } from "vitest";

it("packaged migration survives replay and refuses interrupted/reconnected activation", async () => {
	const root = fileURLToPath(new URL("../../../../", import.meta.url));
	const stage = await mkdtemp(join(root, ".hydration-recovery-"));
	const database = `hydration_${randomUUID().replaceAll("-", "")}`;
	const admin = postgres(process.env.TEST_POSTGRES_ADMIN_URL!, { max: 1 });
	const uri = new URL(process.env.TEST_POSTGRES_ADMIN_URL!);
	uri.pathname = `/${database}`;
	let db: ReturnType<typeof postgres> | undefined;
	let blocker:
		| Awaited<ReturnType<ReturnType<typeof postgres>["reserve"]>>
		| undefined;
	const receipts: unknown[] = [];
	async function run(limits?: Record<string, number>, entry = "migrate.mjs") {
		const started = performance.now();
		const child = spawn(
			process.execPath,
			[join(stage, entry), join(root, "app/src/adapters/server/db/migrations")],
			{
				env: {
					...process.env,
					DATABASE_URL: uri.toString(),
					NODE_NAME: "poly",
					...(limits
						? { POLY_HYDRATION_MIGRATION_LIMITS: JSON.stringify(limits) }
						: {}),
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let output = "";
		child.stdout.on("data", (b) => {
			output += b;
		});
		child.stderr.on("data", (b) => {
			output += b;
		});
		const timer = setTimeout(
			() => child.kill("SIGKILL"),
			limits ? 10000 : 120000,
		);
		const code = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", resolve);
		});
		clearTimeout(timer);
		const result = {
			code,
			elapsed_ms: performance.now() - started,
			receipt: output.includes("COGNI_MIGRATION_RECEIPT_V1"),
			output,
		};
		receipts.push(result);
		return result;
	}
	try {
		for (const [src, dst] of [
			["poly-hydration-migrate.mjs", "migrate.mjs"],
			["poly-hydration-indexes.mjs", "poly-hydration-indexes.mjs"],
			["migrate.mjs", "migrate-core.mjs"],
		])
			await copyFile(join(root, "scripts/db", src!), join(stage, dst!));
		await admin.unsafe(`CREATE DATABASE "${database}"`);
		db = postgres(uri.toString(), { max: 2 });
		// Fresh invocation must hand off to the unchanged core journal owner.
		expect(await run()).toMatchObject({ code: 0, receipt: true });
		const [journal] =
			await db`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
		expect(journal?.count).toBeGreaterThan(0);
		expect(await run()).toMatchObject({ code: 0, receipt: true });
		const [replayed] =
			await db`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
		expect(replayed?.count).toBe(journal?.count);

		// Identical offered workload in the same disposable, fully migrated schema.
		// Warmups are excluded; client samples include pool wait. Other indexes stay installed.
		await db`INSERT INTO users(id,name,wallet_address) VALUES('writer','writer','0x1111111111111111111111111111111111111111')`;
		await db`INSERT INTO billing_accounts(id,owner_user_id,balance_credits) VALUES('writer','writer',0)`;
		const writeReports: Record<
			string,
			{
				raw_ms: number[];
				p50: number;
				p95: number;
				max: number;
				rows_per_second: number;
			}
		> = {};
		for (const indexed of [false, true]) {
			if (!indexed) {
				await db.unsafe(
					"DROP INDEX public.poly_copy_trade_fills_hydration_identity_idx",
				);
				await db.unsafe(
					"DROP INDEX public.poly_trader_current_positions_hydration_key_idx",
				);
			} else expect(await run()).toMatchObject({ code: 0, receipt: true });
			await db`DELETE FROM poly_copy_trade_fills WHERE billing_account_id='writer'`;
			const samples: number[] = [];
			const total = performance.now();
			for (let n = 0; n < 105; n++) {
				const start = performance.now();
				await db`INSERT INTO poly_copy_trade_fills
         (billing_account_id,created_by_user_id,target_id,fill_id,market_id,observed_at,client_order_id,order_id,status,position_lifecycle,shares,attributes)
         SELECT 'writer','writer','11111111-1111-1111-1111-111111111111'::uuid,
         ${`${n}-`} || k,'0x' || lpad(to_hex(k),64,'0'),NOW(),${`${n}-`} || k,${`${n}-`} || k,'filled','closed',1,
         jsonb_build_object('target_wallet','0x1111111111111111111111111111111111111111','condition_id','0x' || lpad(to_hex(k),64,'0'),'token_id',k::text)
         FROM generate_series(1,10) k`;
				await db`UPDATE poly_copy_trade_fills SET updated_at=NOW() WHERE billing_account_id='writer' AND fill_id LIKE ${`${n}-%`}`;
				if (n >= 5) samples.push(performance.now() - start);
			}
			const sorted = [...samples].sort((a, b) => a - b);
			writeReports[indexed ? "indexed" : "baseline"] = {
				raw_ms: samples,
				p50: sorted[50]!,
				p95: sorted[95]!,
				max: sorted.at(-1)!,
				rows_per_second: 1050 / ((performance.now() - total) / 1000),
			};
		}
		const baseline = writeReports.baseline;
		const indexed = writeReports.indexed;
		if (!baseline || !indexed) throw new Error("missing writer measurements");
		console.log(
			JSON.stringify({
				probe: "hydration_index_write_cost",
				server:
					await db`SELECT version(), current_setting('work_mem') AS work_mem,current_setting('max_connections') AS max_connections`,
				resources:
					"shared CI postgres:15-alpine; CPU/memory runner allocation not pinned; production coverage UNKNOWN",
				writeReports,
				p95_ratio: indexed.p95 / baseline.p95,
				throughput_ratio: indexed.rows_per_second / baseline.rows_per_second,
			}),
		);
		// bug.5052 board ruling: sparse copy-fill writes use an absolute latency
		// budget; ratios above remain diagnostic evidence, not release gates.
		expect(indexed.p95).toBeLessThanOrEqual(50);
		// Hold a writer transaction so concurrent CREATE waits on a named backend.
		await db.unsafe(
			"DROP INDEX public.poly_copy_trade_fills_hydration_identity_idx",
		);
		blocker = await db.reserve();
		await blocker`BEGIN`;
		await blocker`LOCK TABLE poly_copy_trade_fills IN ROW EXCLUSIVE MODE`;
		const interrupted = run({
			attemptMs: 2000,
			buildMs: 1000,
			cleanupMs: 500,
			cancelMs: 100,
		});
		// Bounded readiness polling is part of the test, never a guessed sleep before kill.
		let pid: number | undefined;
		for (let i = 0; i < 100 && !pid; i++) {
			const [row] =
				await admin`SELECT pid FROM pg_stat_activity WHERE datname=${database} AND application_name='poly-hydration-migrate' AND query LIKE 'CREATE INDEX CONCURRENTLY%'`;
			pid = row?.pid;
			if (!pid) await new Promise((r) => setTimeout(r, 20));
		}
		expect(pid).toBeDefined();
		await admin`SELECT pg_terminate_backend(${pid!})`;
		const lost = await interrupted;
		expect(lost.code).not.toBe(0);
		expect(lost.receipt).toBe(false);
		expect(lost.elapsed_ms).toBeLessThan(10000);
		await blocker`ROLLBACK`;
		blocker.release();
		blocker = undefined;
		const [exited] =
			await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=${database} AND application_name='poly-hydration-migrate'`;
		expect(exited?.count).toBe(0);
		const [lock] =
			await db`SELECT pg_try_advisory_lock(74145755719937::bigint) AS acquired`;
		expect(lock?.acquired).toBe(true);
		await db`SELECT pg_advisory_unlock_all()`;
		// If interruption left an invalid unowned index, replay must refuse it.
		const [state] =
			await db`SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('public.poly_copy_trade_fills_hydration_identity_idx')`;
		if (state && !state.indisvalid) {
			expect(await run()).toMatchObject({ receipt: false });
			// Only this disposable DB owner may remove its interrupted fixture.
			await db.unsafe(
				"DROP INDEX public.poly_copy_trade_fills_hydration_identity_idx",
			);
		}
		expect(await run()).toMatchObject({ code: 0, receipt: true });
		// A finite timeout must cancel/settle without handing off to core.
		await db.unsafe(
			"DROP INDEX public.poly_copy_trade_fills_hydration_identity_idx",
		);
		blocker = await db.reserve();
		await blocker`BEGIN`;
		await blocker`LOCK TABLE poly_copy_trade_fills IN ROW EXCLUSIVE MODE`;
		const timed = await run({
			attemptMs: 1500,
			buildMs: 200,
			cleanupMs: 300,
			cancelMs: 100,
		});
		expect(timed.code).not.toBe(0);
		expect(timed.receipt).toBe(false);
		expect(timed.output).toContain("statement timeout");
		expect(timed.elapsed_ms).toBeLessThan(10000);
		await blocker`ROLLBACK`;
		blocker.release();
		blocker = undefined;
		const [active] =
			await admin`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=${database} AND application_name='poly-hydration-migrate'`;
		expect(active?.count).toBe(0);
		// Failed owned build cleanup/replay, then old core can replay with retained indexes.
		expect(await run()).toMatchObject({ code: 0, receipt: true });
		const [retained] =
			await db`SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('public.poly_copy_trade_fills_hydration_identity_idx')`;
		expect(retained?.indisvalid).toBe(true);
		expect(await run(undefined, "migrate-core.mjs")).toMatchObject({
			code: 0,
			receipt: true,
		});
		const [facts] =
			await db`SELECT count(*)::int AS count FROM poly_copy_trade_fills WHERE billing_account_id='writer'`;
		expect(facts?.count).toBe(1050);
	} finally {
		// Keep child-process diagnostics even when an activation assertion fails.
		console.log(
			JSON.stringify({
				probe: "hydration_packaged_recovery",
				database: "disposable",
				receipts,
			}),
		);
		if (blocker) {
			await blocker`ROLLBACK`;
			blocker.release();
		}
		await db?.end({ timeout: 1 });
		await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
		await admin.end({ timeout: 1 });
		await rm(stage, { recursive: true, force: true });
	}
}, 180000);
