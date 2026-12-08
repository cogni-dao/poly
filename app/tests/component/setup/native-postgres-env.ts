// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/setup/native-postgres-env`
 * Purpose: Admit explicit native component-test URLs before setup side effects.
 * Scope: Test-only URL admission; does not discover clusters or connect to them.
 * Invariants: One query-free loopback endpoint, explicit roles, shared app/service database.
 * Side-effects: none
 * Links: bug.5101, native-component-database-isolation hub design
 * @internal
 */

type NativeKey =
  | "TEST_POSTGRES_ADMIN_URL"
  | "DATABASE_URL"
  | "DATABASE_SERVICE_URL";

function parseNativeUrl(value: string | undefined, key: NativeKey): URL {
  // Never include caller values in errors: URLs contain credentials.
  const refuse = () => new Error(`Unsafe native component Postgres ${key}`);
  if (!value || value.trim() !== value || /[\s?#]/.test(value)) {
    throw refuse();
  }
  // postgres 3.4.9 extracts authority after the FIRST raw @, whereas URL
  // interprets the LAST one. Admit a single literal endpoint and exactly one
  // raw delimiter; escaped @/comma/colon inside credentials remain supported.
  if (
    !/^(?:postgres|postgresql):\/\/[^@/,\\]+@(localhost|127\.0\.0\.1):[0-9]+\/[A-Za-z0-9_-]+$/.test(
      value
    )
  ) {
    throw refuse();
  }
  let url: URL;
  try {
    url = new URL(value);
    // WHATWG accepts malformed escapes in userinfo; the driver decodes both
    // fields on client construction. Refuse that failure before mutating env.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw refuse();
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.port ||
    Number(url.port) < 1 ||
    Number(url.port) > 65535 ||
    Number(url.port) === 5432 ||
    !url.username ||
    !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)
  ) {
    throw refuse();
  }
  return url;
}

export function nativePostgresEnv(
  env: NodeJS.ProcessEnv
): Record<NativeKey, string> | undefined {
  // Only absence selects Docker. An empty selector must not fall through.
  if (env.TEST_POSTGRES_ADMIN_URL === undefined) return undefined;
  const admin = parseNativeUrl(
    env.TEST_POSTGRES_ADMIN_URL,
    "TEST_POSTGRES_ADMIN_URL"
  );
  const app = parseNativeUrl(env.DATABASE_URL, "DATABASE_URL");
  const service = parseNativeUrl(
    env.DATABASE_SERVICE_URL,
    "DATABASE_SERVICE_URL"
  );
  if (
    [app, service].some(
      (url) => url.hostname !== admin.hostname || url.port !== admin.port
    ) ||
    app.pathname !== service.pathname
  ) {
    throw new Error(
      "Native component Postgres URLs must share an endpoint and app database"
    );
  }
  return {
    TEST_POSTGRES_ADMIN_URL: env.TEST_POSTGRES_ADMIN_URL,
    DATABASE_URL: env.DATABASE_URL as string,
    DATABASE_SERVICE_URL: env.DATABASE_SERVICE_URL as string,
  };
}
