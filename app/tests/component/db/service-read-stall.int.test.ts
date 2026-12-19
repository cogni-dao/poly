// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/service-read-stall`
 * Purpose: Fault test for bug.5200: a blackholed service-read socket during pending reads
 *   recovers on a fresh client generation without a restart and without 53300.
 * Scope: Real Postgres with SSL on and a service role at the shared-tier connection limit
 *   (4). A TCP proxy in front of the read pool stops forwarding (both directions, no FIN)
 *   while reads are pending. The control store and the preview ledger are built BEFORE the
 *   stall and keep their handle.
 * Invariants:
 *   - within 20 s of the stall, reads through BOTH readers succeed on generation 2;
 *   - pending reads fail with service_read_stalled; the process terminates its own tagged
 *     backend; no error anywhere is 53300;
 *   - the role holds 4 of 4 connections throughout (service 1 + read 1 + 2 fillers for the
 *     leader and trading slots), so the reconnect only fits after the termination.
 * Side-effects: ALTER SYSTEM ssl (enabled when off, reset after), one temporary role,
 *   files in the server data directory (self-signed cert via COPY ... TO PROGRAM).
 * Links: src/adapters/server/db/service-read-handle.ts, work/items/bug.5200
 * @internal
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createServiceDbClient,
  createServiceReadDbClient,
} from "@cogni/db-client/service";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createServiceReadHandle,
  inspectServiceReadGeneration,
  readRoleStatementTimeoutMs,
  type ServiceReadHandle,
  terminateServiceReadGeneration,
} from "@/adapters/server/db/service-read-handle";
import { createMakerControlStore } from "@/features/algorithms/market-maker/runtime";
import { createOrderLedger } from "@/features/trading/order-ledger";
import { isServiceReadStalled } from "@/shared/db/service-read-stall";

const ROLE = "bug5200_service";
const ROLE_PASSWORD = "bug5200_pass";
/** shared-default-v1 service role limit on candidate-a/preview. */
const ROLE_CONNECTION_LIMIT = 4;

type Pair = { client: net.Socket; upstream: net.Socket; frozen: boolean };

/** TCP proxy whose existing connections can be frozen silently: no bytes, no FIN, no RST. */
async function startBlackholeProxy(host: string, port: number) {
  const pairs = new Set<Pair>();
  const server = net.createServer((client) => {
    const upstream = net.connect(port, host);
    const pair: Pair = { client, upstream, frozen: false };
    pairs.add(pair);
    client.on("data", (d) => {
      if (!pair.frozen) upstream.write(d);
    });
    upstream.on("data", (d) => {
      if (!pair.frozen) client.write(d);
    });
    const close = (other: net.Socket) => () => {
      if (!pair.frozen) other.destroy();
    };
    client.on("close", close(upstream));
    upstream.on("close", close(client));
    client.on("error", () => {});
    upstream.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    blackhole() {
      for (const pair of pairs) pair.frozen = true;
    },
    async close() {
      for (const pair of pairs) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function silentLogger(): Logger {
  const logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return logger as unknown as Logger;
}

function codeOf(err: unknown): string | undefined {
  let current: unknown = err;
  for (let i = 0; i < 4 && current && typeof current === "object"; i++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function hasCapacityError(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 4 && current && typeof current === "object"; i++) {
    const record = current as { code?: unknown; message?: unknown };
    if (record.code === "53300") return true;
    if (/too many connections/i.test(String(record.message ?? ""))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Turn SSL on when the server has it off (testcontainers' postgres image ships it off). */
async function ensureServerSsl(admin: postgres.Sql): Promise<boolean> {
  const [current] = await admin`SHOW ssl`;
  if (current?.ssl === "on") return false;
  const dir = mkdtempSync(path.join(tmpdir(), "bug5200-ssl-"));
  try {
    const key = path.join(dir, "server.key");
    const crt = path.join(dir, "server.crt");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=localhost", "-keyout", key, "-out", crt,
      ],
      { stdio: "ignore" }
    );
    const [dataDir] = await admin`SHOW data_directory`;
    const target = String(dataDir?.data_directory);
    for (const [file, name] of [
      [crt, "bug5200.crt"],
      [key, "bug5200.key"],
    ] as const) {
      const b64 = readFileSync(file).toString("base64");
      // Superuser writes the file server-side; base64 is one line, so COPY adds no escapes.
      await admin.unsafe(
        `COPY (SELECT '${b64}') TO PROGRAM 'base64 -d > "${target}/${name}" && chmod 600 "${target}/${name}"'`
      );
    }
    await admin.unsafe(`ALTER SYSTEM SET ssl_cert_file = '${target}/bug5200.crt'`);
    await admin.unsafe(`ALTER SYSTEM SET ssl_key_file = '${target}/bug5200.key'`);
    await admin.unsafe("ALTER SYSTEM SET ssl = on");
    await admin`SELECT pg_reload_conf()`;
    for (let i = 0; i < 50; i++) {
      const [row] = await admin`SHOW ssl`;
      if (row?.ssl === "on") return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("ssl did not turn on");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("service-read pool recovers from a blackholed socket (bug.5200)", () => {
  const serviceUrl = process.env.DATABASE_SERVICE_URL ?? "";
  const adminUrl = process.env.TEST_POSTGRES_ADMIN_URL ?? "";
  const target = new URL(serviceUrl || "postgres://x@localhost:1/x");
  const dbName = target.pathname.slice(1);
  const roleUrl = (host: string, port: number) =>
    `postgresql://${ROLE}:${ROLE_PASSWORD}@${host}:${port}/${dbName}?sslmode=require`;

  let admin: postgres.Sql;
  let sslEnabledHere = false;
  let proxy: Awaited<ReturnType<typeof startBlackholeProxy>>;
  let handle: ServiceReadHandle | undefined;
  const closers: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    if (!serviceUrl || !adminUrl) throw new Error("run via test:component");
    const adminTarget = new URL(adminUrl);
    adminTarget.pathname = `/${dbName}`;
    admin = postgres(adminTarget.toString(), { max: 1, onnotice: () => {} });
    sslEnabledHere = await ensureServerSsl(admin);
    await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin.unsafe(
      `CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}' BYPASSRLS CONNECTION LIMIT ${ROLE_CONNECTION_LIMIT}`
    );
    await admin.unsafe(`GRANT CONNECT ON DATABASE "${dbName}" TO ${ROLE}`);
    await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
    proxy = await startBlackholeProxy(target.hostname, Number(target.port));
  }, 60_000);

  afterAll(async () => {
    await handle?.close();
    for (const close of closers.reverse()) await close().catch(() => {});
    await proxy?.close();
    if (admin) {
      await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ${ROLE}`;
      await admin.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${ROLE}`);
      await admin.unsafe(`REVOKE ALL ON SCHEMA public FROM ${ROLE}`);
      await admin.unsafe(`REVOKE ALL ON DATABASE "${dbName}" FROM ${ROLE}`);
      await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
      if (sslEnabledHere) {
        await admin.unsafe("ALTER SYSTEM RESET ssl");
        await admin.unsafe("ALTER SYSTEM RESET ssl_cert_file");
        await admin.unsafe("ALTER SYSTEM RESET ssl_key_file");
        await admin`SELECT pg_reload_conf()`;
      }
      await admin.end({ timeout: 1 });
    }
  }, 60_000);

  it("fails pending reads with service_read_stalled, terminates its own tagged backend and serves boot-time readers on a fresh generation within 20 s", async () => {
    const directUrl = roleUrl(target.hostname, Number(target.port));
    const serviceDb = createServiceDbClient(directUrl, { max: 1 });
    closers.push(() => serviceDb.$client.end({ timeout: 0 }));
    // The leader and trading slots of a preview pod: the role is at 4 of 4 once the
    // service pool and the read generation connect.
    for (let i = 0; i < 2; i++) {
      const filler = postgres(directUrl, { max: 1, idle_timeout: 0, onnotice: () => {} });
      await filler`SELECT 1`;
      closers.push(() => filler.end({ timeout: 0 }));
    }
    await serviceDb.execute("select 1");

    const events: Array<Record<string, unknown>> = [];
    handle = createServiceReadHandle({
      bootId: `t${Date.now().toString(36)}`,
      connect: (applicationName, instrument, settings) =>
        createServiceReadDbClient(roleUrl("127.0.0.1", proxy.port), {
          max: 1,
          applicationName,
          instrument,
          ...(settings.statementTimeoutMs !== undefined
            ? { sessionStatementTimeoutMs: settings.statementTimeoutMs }
            : {}),
        }),
      resolveRoleStatementTimeoutMs: () => readRoleStatementTimeoutMs(serviceDb),
      inspectGeneration: (name) => inspectServiceReadGeneration(serviceDb, name),
      terminateGeneration: (name) => terminateServiceReadGeneration(serviceDb, name),
      log: {
        info: (fields) => events.push(fields),
        warn: (fields) => events.push(fields),
      },
    });
    const readDb = handle.db;
    const generationOne = handle.applicationName();

    // Built BEFORE the stall, exactly as the container builds them at boot.
    const store = createMakerControlStore(serviceDb, readDb);
    const ledger = createOrderLedger({
      db: serviceDb as unknown as PostgresJsDatabase<Record<string, unknown>>,
      hotDb: serviceDb as unknown as PostgresJsDatabase<Record<string, unknown>>,
      readDb: readDb as unknown as PostgresJsDatabase<Record<string, unknown>>,
      serializeMakerReads: true,
      logger: silentLogger(),
      resolveExecutionMode: async () => "paper",
    });
    const ledgerRead = () =>
      ledger.readMakerMarketExposure?.({
        billing_account_id: "bug5200-account",
        created_by_user_id: "bug5200-user",
        market_id: "prediction-market:polymarket:0xbug5200",
      }) as Promise<unknown>;

    await expect(store.listMakerControls("preview")).resolves.toEqual([]);
    await expect(ledgerRead()).resolves.toEqual([]);
    const [sslRow] = await admin`SELECT s.ssl FROM pg_stat_ssl s JOIN pg_stat_activity a USING (pid)
      WHERE a.application_name = ${generationOne}`;
    expect(sslRow?.ssl).toBe(true);
    const [roleCount] = await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ${ROLE}`;
    expect(roleCount?.n).toBe(ROLE_CONNECTION_LIMIT);

    type Outcome = { reader: "store" | "ledger"; at: number; ok: boolean; err?: unknown };
    const outcomes: Outcome[] = [];
    const record = (reader: Outcome["reader"], read: () => Promise<unknown>) =>
      read().then(
        () => outcomes.push({ reader, at: Date.now(), ok: true }),
        (err: unknown) => outcomes.push({ reader, at: Date.now(), ok: false, err })
      );

    // A read in flight when the socket goes silent.
    const inFlight = readDb.$client`SELECT pg_sleep(0.3)`.then(
      () => "ok",
      (err: unknown) => err
    );
    await new Promise((r) => setTimeout(r, 50));
    proxy.blackhole();
    const stalledAt = Date.now();

    let stop = false;
    const loop = (async () => {
      while (!stop) {
        void record("store", () => store.listMakerControls("preview"));
        void record("ledger", ledgerRead);
        await new Promise((r) => setTimeout(r, 500));
      }
    })();

    const recoveredBoth = () =>
      (["store", "ledger"] as const).every((reader) =>
        outcomes.some((o) => o.reader === reader && o.ok && o.at > stalledAt)
      );
    while (!recoveredBoth() && Date.now() - stalledAt < 25_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    stop = true;
    await loop;
    await new Promise((r) => setTimeout(r, 3_000)); // let in-flight loop reads settle

    expect(isServiceReadStalled(await inFlight)).toBe(true);
    for (const reader of ["store", "ledger"] as const) {
      const firstOk = outcomes.find((o) => o.reader === reader && o.ok && o.at > stalledAt);
      expect(firstOk, `${reader} recovered`).toBeDefined();
      expect((firstOk?.at ?? Infinity) - stalledAt).toBeLessThanOrEqual(20_000);
    }
    const failures = outcomes.filter((o) => !o.ok);
    expect(failures.some((o) => isServiceReadStalled(o.err))).toBe(true);
    expect(failures.filter((o) => hasCapacityError(o.err))).toEqual([]);
    // Every failure is a deadline (57014) or the stall code — nothing else.
    expect(
      failures
        .map((o) => codeOf(o.err))
        .filter((code) => code !== "57014" && code !== "service_read_stalled")
    ).toEqual([]);

    const recycled = events.filter((e) => e.event === "adapter.db_service_read.recycled");
    expect(recycled).toHaveLength(1);
    expect(recycled[0]).toMatchObject({
      generation: 1,
      next_generation: 2,
      application_name: generationOne,
      terminated: 1,
      terminate_error: null,
    });
    expect(Number(recycled[0]?.stall_ms)).toBeGreaterThanOrEqual(15_000);
    const stalled = events.find((e) => e.event === "adapter.db_service_read.stalled");
    expect(stalled).toMatchObject({ generation: 1, backend_count: 1 });

    expect(handle.generation()).toBe(2);
    const live = await admin`SELECT a.application_name, s.ssl FROM pg_stat_activity a
      JOIN pg_stat_ssl s USING (pid) WHERE a.usename = ${ROLE}
        AND starts_with(a.application_name, 'cogni_service_read:')`;
    expect(live).toEqual([{ application_name: handle.applicationName(), ssl: true }]);
    // The role has no default here, so the fresh generation carries the 10 s cap.
    const [timeout] = await readDb.$client`SHOW statement_timeout`;
    expect(timeout?.statement_timeout).toBe("10s");
  }, 60_000);
});
