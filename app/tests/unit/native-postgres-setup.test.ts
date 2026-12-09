// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/native-postgres-setup`
 * Purpose: Prove real global setup preserves isolated targets and refuses before IO.
 * Scope: Mock Docker and migration execution; inspect real lazy postgres clients without queries.
 * Invariants: Refused inputs leave env unchanged; no socket is opened; Docker retains its preflights.
 * Side-effects: process.env (restored after each test)
 * Links: bug.5101, vitest.config.mts, tests/component/setup/testcontainers-postgres.global.ts
 * @internal
 */

import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const container = {
    withPullPolicy: vi.fn().mockReturnThis(),
    withCopyFilesToContainer: vi.fn().mockReturnThis(),
    start: vi.fn(),
    exec: vi.fn(),
    stop: vi.fn(),
    getConnectionUri: () =>
      "postgresql://postgres:fixture@localhost:55987/postgres",
    getUsername: () => "postgres",
    getPassword: () => "fixture",
    getHost: () => "localhost",
    getMappedPort: () => 55987,
  };
  return {
    container,
    construct: vi.fn(),
    migrate: vi.fn(),
    socket: vi.fn(),
    client: vi.fn(() => {
      throw new Error("Unexpected setup postgres client construction");
    }),
    network: vi.fn(() => {
      throw new Error("Unexpected network attempt");
    }),
  };
});

// Every postgres import reachable from setup (including db-client factories)
// must hit this constructor tripwire. Driver characterization explicitly loads
// the actual package below, independent of this mock.
vi.mock("postgres", () => ({ default: mocks.client }));

vi.mock("@testcontainers/postgresql", () => ({
  PostgreSqlContainer: class {
    constructor() {
      mocks.construct();
    }
    withPullPolicy() {
      mocks.container.withPullPolicy();
      return mocks.container;
    }
  },
}));
vi.mock("testcontainers", () => ({
  PullPolicy: { alwaysPull: () => "always" },
}));
vi.mock("node:child_process", () => ({ execSync: mocks.migrate }));

import { setup } from "../component/setup/testcontainers-postgres.global";

const { default: actualPostgres } =
  await vi.importActual<typeof import("postgres")>("postgres");

const keys = [
  "TEST_POSTGRES_ADMIN_URL",
  "DATABASE_URL",
  "DATABASE_SERVICE_URL",
] as const;
const valid = {
  TEST_POSTGRES_ADMIN_URL:
    "postgresql://postgres:admin@localhost:55987/postgres",
  DATABASE_URL: "postgresql://app_fixture:app@localhost:55987/cogni_apptest",
  DATABASE_SERVICE_URL:
    "postgresql://service_fixture:service@localhost:55987/cogni_apptest",
};
let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  Object.assign(process.env, valid);
  vi.clearAllMocks();
  // Cover plain TCP, TLS and direct Socket usage even if a client bypasses the
  // postgres constructor. A failure is immediate and cannot contact a target.
  vi.spyOn(net, "connect").mockImplementation(mocks.network);
  vi.spyOn(net, "createConnection").mockImplementation(mocks.network);
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(mocks.network);
  vi.spyOn(tls, "connect").mockImplementation(mocks.network);
  mocks.container.start.mockResolvedValue(mocks.container);
  mocks.container.exec.mockImplementation(async (args: string[]) => {
    const command = args.join(" ");
    if (command.includes("SELECT current_user"))
      return { exitCode: 0, output: "service_apptest\n" };
    if (command.includes("SELECT count(*)"))
      return { exitCode: 0, output: "3\n" };
    return { exitCode: 0, output: "" };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

describe("native component setup admission", () => {
  it("arms actual setup client and TCP/TLS tripwires without performing IO", () => {
    expect(() => postgres(valid.DATABASE_URL)).toThrow(
      "Unexpected setup postgres client construction"
    );
    expect(mocks.client).toHaveBeenCalledOnce();
    expect(() => net.connect(5432, "remote.example")).toThrow(
      "Unexpected network attempt"
    );
    expect(() => net.createConnection(5432, "remote.example")).toThrow(
      "Unexpected network attempt"
    );
    expect(() => new net.Socket().connect(5432, "remote.example")).toThrow(
      "Unexpected network attempt"
    );
    expect(() => tls.connect(5432, "remote.example")).toThrow(
      "Unexpected network attempt"
    );
    expect(mocks.network).toHaveBeenCalledTimes(4);
  });
  it.each([
    "localhost",
    "127.0.0.1",
  ])("preserves explicit role URLs on %s", async (host) => {
    for (const key of keys)
      process.env[key] = valid[key].replace("localhost", host);
    const expected = Object.fromEntries(
      keys.map((key) => [key, process.env[key]])
    );
    await setup();
    for (const key of keys) expect(process.env[key]).toBe(expected[key]);
    expect(process.env.APP_ENV).toBe("test");
    expect(mocks.construct).not.toHaveBeenCalled();
    expect(mocks.migrate).not.toHaveBeenCalled();
    // The worker setup is executed after global setup; it must not assign DB URLs.
    const worker = readFileSync(
      new URL("../setup.ts", import.meta.url),
      "utf8"
    );
    expect(worker).not.toMatch(/^\s*(DATABASE_URL|DATABASE_SERVICE_URL)\s*:/m);
  });

  const badValues: (string | undefined)[] = [
    undefined,
    "",
    " ",
    "not a URL",
    "https://app@localhost:55987/db",
    "postgresql://app@localhost/db",
    "postgresql://app@localhost:0/db",
    "postgresql://app@localhost:5432/db",
    "postgresql://app@remote.example:55987/db",
    "postgresql://app@[::1]:55987/db",
    "postgresql://app@[::ffff:127.0.0.1]:55987/db",
    "postgresql://localhost:55987/db",
    "postgresql://app@localhost:55987/",
    "postgresql://app@localhost:55987/a/b",
    "postgresql://app@localhost:55987/%64b",
    "postgresql://app@localhost,remote:55987/db",
    " postgresql://app@localhost:55987/db",
    "postgresql://app@localhost:55987/db#",
    "postgresql://app@localhost:55987/db?",
    "postgresql://app@localhost:55988/db",
    "postgresql://app@127.0.0.1:55987/db",
  ];
  const credentialCases = [
    "app:pass@remote.example:5432,ignored",
    "app:pass@remote.example:5432%2Cignored",
    "app:pass@remote.example:5432",
    "app:%ZZ",
    "%ZZ:p",
    "app:%",
    "app:%C3%28",
  ];
  const queries = [
    "database=other_db",
    "user=other_role",
    "database=one&database=two",
    "%64atabase=other_db",
    "user=one&user=two",
    "host=remote.example",
    "hostaddr=1.2.3.4",
    "port=5432",
    "service=production",
    "application_name=innocent",
  ];
  for (const key of keys) {
    // Missing admin selects Docker; all other missing values must fail closed.
    const values =
      key === "TEST_POSTGRES_ADMIN_URL" ? badValues.slice(1) : badValues;
    for (const [index, value] of [
      ...values,
      ...queries.map((q) => `${valid[key]}?${q}`),
      // Keep the database equal to the valid fixture so a cross-DB mismatch
      // cannot accidentally hide the authority/userinfo admission defect.
      ...credentialCases.map(
        (credentials) =>
          `postgresql://${credentials}@localhost:55987${new URL(valid[key]).pathname}`
      ),
    ].entries()) {
      it(`refuses ${key} case ${index} before mutation or IO`, async () => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
        const before = { ...process.env };
        await expect(setup()).rejects.toThrow(
          /native component Postgres|Native component Postgres/
        );
        expect(process.env).toEqual(before);
        expect(mocks.construct).not.toHaveBeenCalled();
        expect(mocks.container.start).not.toHaveBeenCalled();
        expect(mocks.migrate).not.toHaveBeenCalled();
        expect(mocks.client).not.toHaveBeenCalled();
        expect(mocks.network).not.toHaveBeenCalled();
      });
    }
  }

  it("retains Docker provisioning, migrations, preflights and teardown when selector is absent", async () => {
    delete process.env.TEST_POSTGRES_ADMIN_URL;
    const teardown = await setup();
    expect(mocks.container.start).toHaveBeenCalledOnce();
    expect(process.env.TEST_POSTGRES_ADMIN_URL).toBe(
      mocks.container.getConnectionUri()
    );
    expect(process.env.DATABASE_URL).toBe(
      "postgresql://app_apptest:app_user_pass@localhost:55987/cogni_apptest"
    );
    expect(process.env.DATABASE_SERVICE_URL).toBe(
      "postgresql://service_apptest:service_pass@localhost:55987/cogni_apptest"
    );
    expect(mocks.migrate).toHaveBeenCalledWith("pnpm -w db:migrate:direct", {
      stdio: "inherit",
    });
    expect(mocks.container.exec).toHaveBeenCalledTimes(6);
    const commands = mocks.container.exec.mock.calls
      .map(([args]) => args.join(" "))
      .join("\n");
    expect(commands).toContain("bash /tmp/provision.sh");
    expect(commands).toContain("SELECT current_user");
    expect(commands).toContain("NOT c.relforcerowsecurity");
    expect(commands).toContain("NOT c.relrowsecurity");
    expect(commands).toContain("SELECT count(*)");
    expect(teardown).toBeTypeOf("function");
    await teardown?.();
    expect(mocks.container.stop).toHaveBeenCalledOnce();
  });
});

describe("locked postgres driver identity without connections", () => {
  async function inspect(
    url: string,
    user: string,
    database: string,
    applicationName?: string
  ) {
    const sql = actualPostgres(url, {
      max: 1,
      idle_timeout: 20,
      connect_timeout: 10,
      ...(applicationName
        ? { connection: { application_name: applicationName } }
        : {}),
      socket: () => {
        mocks.socket();
        throw new Error("Unexpected socket attempt");
      },
    });
    try {
      expect(sql.options.host).toEqual(["localhost"]);
      expect(sql.options.port).toEqual([55987]);
      expect(sql.options.user).toBe(user);
      expect(sql.options.database).toBe(database);
      expect(sql.options.connection).not.toHaveProperty("user");
      expect(sql.options.connection).not.toHaveProperty("database");
      expect({
        user: sql.options.user,
        database: sql.options.database,
        ...sql.options.connection,
      }).toMatchObject({ user, database });
    } finally {
      await sql.end();
    }
    expect(mocks.socket).not.toHaveBeenCalled();
    expect(mocks.network).not.toHaveBeenCalled();
  }

  it("keeps admitted app/service and authority scratch identities at driver startup", async () => {
    await setup();
    await inspect(
      process.env.DATABASE_URL as string,
      "app_fixture",
      "cogni_apptest",
      "cogni_template_app"
    );
    await inspect(
      process.env.DATABASE_SERVICE_URL as string,
      "service_fixture",
      "cogni_apptest",
      "cogni_service"
    );
    // Same transformation as authority migration urlFor: replace DB, optionally role/password.
    for (const role of [
      undefined,
      "owner_fixture",
      "app_authority",
      "service_authority",
      "migration_authority",
    ]) {
      const url = new URL(process.env.TEST_POSTGRES_ADMIN_URL as string);
      url.pathname = "/authority_scratch";
      if (role) {
        url.username = role;
        url.password = "isolated_authority_fixture";
      }
      await inspect(url.toString(), role ?? "postgres", "authority_scratch");
    }
  });

  it("characterizes why a database/user query cannot be admitted", async () => {
    const sql = actualPostgres(
      `${valid.DATABASE_URL}?database=other_db&user=other_role`,
      {
        socket: () => {
          mocks.socket();
          throw new Error("Unexpected socket attempt");
        },
      }
    );
    try {
      expect({
        user: sql.options.user,
        database: sql.options.database,
        ...sql.options.connection,
      }).toMatchObject({ user: "other_role", database: "other_db" });
    } finally {
      await sql.end();
    }
    expect(mocks.socket).not.toHaveBeenCalled();
  });

  it("characterizes raw-authority routing mismatch without any connection", async () => {
    const url =
      "postgresql://app:pass@remote.example:5432,ignored@localhost:55987/db";
    expect(new URL(url).hostname).toBe("localhost");
    const sql = actualPostgres(url, {
      socket: () => {
        mocks.socket();
        throw new Error("Unexpected socket attempt");
      },
    });
    try {
      expect(sql.options.host[0]).toBe("remote.example");
      expect(sql.options.port[0]).toBe(5432);
    } finally {
      await sql.end();
    }
    expect(mocks.socket).not.toHaveBeenCalled();
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it.each([
    "postgresql://app:%ZZ@localhost:55987/db",
    "postgresql://%ZZ:p@localhost:55987/db",
  ])("characterizes invalid userinfo decoding without connecting: %s", (url) => {
    expect(() => actualPostgres(url)).toThrow(URIError);
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it("preserves legitimate encoded credentials through admission and the real driver", async () => {
    for (const key of keys) {
      const url = new URL(valid[key]);
      url.username = "fixture%40role";
      url.password = "p%40ss%3Aword%2C%2F%25";
      process.env[key] = url.toString();
    }
    const expected = Object.fromEntries(
      keys.map((key) => [key, process.env[key]])
    );
    await setup();
    for (const key of keys) {
      expect(process.env[key]).toBe(expected[key]);
      const sql = actualPostgres(process.env[key] as string, {
        socket: () => {
          mocks.socket();
          throw new Error("Unexpected socket attempt");
        },
      });
      try {
        expect(sql.options.host).toEqual(["localhost"]);
        expect(sql.options.port).toEqual([55987]);
        expect(sql.options.user).toBe("fixture@role");
        expect(sql.options.pass).toBe("p@ss:word,/%");
        expect(sql.options.database).toBe(
          key === "TEST_POSTGRES_ADMIN_URL" ? "postgres" : "cogni_apptest"
        );
      } finally {
        await sql.end();
      }
    }
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.socket).not.toHaveBeenCalled();
    expect(mocks.network).not.toHaveBeenCalled();
  });
});
