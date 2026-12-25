// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/service-links-config`
 * Purpose: Load this deployment's `trusted_homes` section from `.cogni/service-links.yaml`,
 *   keyed by `DEPLOY_ENVIRONMENT`.
 * Scope: Single synchronous file read at boot using strict `parseTrustedHomes` from
 *   `@cogni/agent-grants/service-auth`.
 * Invariants:
 *   - FAIL_CLOSED: missing, unreadable, or malformed config yields zero trusted homes.
 *   - LOUD_ON_MISTAKES: logs one warning naming reason (never file contents).
 * Side-effects: IO (one synchronous file read at boot)
 * Links: .cogni/service-links.yaml, https://node-template.cognidao.org/knowledge/node-service-enrollment
 * @internal
 */

import fs from "node:fs";
import path from "node:path";
import { parseTrustedHomes, type TrustedHome } from "@cogni/agent-grants/service-auth";
import type { Logger } from "pino";
import { parse as parseYaml } from "yaml";

export interface ServiceLinksConfig {
  readonly trustedHomes: readonly TrustedHome[];
}

const NONE: ServiceLinksConfig = { trustedHomes: [] };
export const SERVICE_LINKS_FILE = path.join(".cogni", "service-links.yaml");

export function loadServiceLinksConfig(deps: {
  readonly environment: string | undefined;
  readonly repoRoot: string | undefined;
  readonly log: Pick<Logger, "debug" | "warn">;
  readonly read?: (file: string) => string;
}): ServiceLinksConfig {
  if (!deps.environment || !deps.repoRoot) return NONE;
  let text: string;
  try {
    text = (deps.read ?? ((file) => fs.readFileSync(file, "utf8")))(
      path.join(deps.repoRoot, SERVICE_LINKS_FILE)
    );
  } catch {
    deps.log.warn(
      { event: "service_links.config", reason: "file_unreadable", environment: deps.environment },
      "service_links.config"
    );
    return NONE;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    deps.log.warn(
      { event: "service_links.config", reason: "file_malformed", environment: deps.environment },
      "service_links.config"
    );
    return NONE;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    deps.log.warn(
      { event: "service_links.config", reason: "file_malformed", environment: deps.environment },
      "service_links.config"
    );
    return NONE;
  }
  const section = (parsed as Record<string, unknown>)[deps.environment];
  if (section === undefined) {
    deps.log.debug({ environment: deps.environment, trustedHomes: 0 }, "service_links.config");
    return NONE;
  }
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    deps.log.warn(
      { event: "service_links.config", reason: "file_malformed", environment: deps.environment },
      "service_links.config"
    );
    return NONE;
  }
  const trustedHomes = parseTrustedHomes(
    (section as { trusted_homes?: unknown }).trusted_homes
  );
  deps.log.debug(
    { environment: deps.environment, trustedHomes: trustedHomes.length },
    "service_links.config"
  );
  return { trustedHomes };
}
