// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/service-auth`
 * Purpose: Thin target-side composition of `@cogni/agent-grants/service-auth` verifier
 *   over this deployment's `trusted_homes` from `.cogni/service-links.yaml`.
 * Scope: Verifier and structured `service_auth.verified` / `service_auth.rejected` logs.
 *   Never logs tokens or keys. Poly acts as a target node (no signing seed required).
 * Invariants:
 *   - FAIL_CLOSED: empty `trustedHomes` rejects every assertion as `untrusted_issuer`.
 *   - NO_TOKEN_IN_LOGS: logs issuer, service, and rejection code only.
 *   - SINGLE_REPLICA_REPLAY: in-memory replay store (poly production runs 1 replica).
 * Side-effects: IO (JWKS fetch against listed home origins, structured log emission)
 * Links: https://node-template.cognidao.org/knowledge/node-service-enrollment
 * @internal
 */

import {
  createMemoryReplayStore,
  createServiceAssertionVerifier,
  type ServiceAssertionResult,
  type ServiceAssertionVerifier,
  type TrustedHome,
} from "@cogni/agent-grants/service-auth";
import type { Logger } from "pino";
import { EVENT_NAMES } from "@/shared/observability/events";

export interface ServiceAuth {
  readonly verifier: ServiceAssertionVerifier;
  verify(token: string): Promise<ServiceAssertionResult>;
}

const QUIET_REFUSALS: ReadonlySet<string> = new Set(["untrusted_issuer", "malformed"]);

export function createServiceAuth(deps: {
  trustedHomes: readonly TrustedHome[];
  nodeId: string;
  log: Pick<Logger, "debug" | "info" | "warn">;
}): ServiceAuth {
  const verifier = createServiceAssertionVerifier({
    selfNodeId: deps.nodeId,
    trustedHomes: [...deps.trustedHomes],
    replay: createMemoryReplayStore(),
  });
  return {
    verifier,
    async verify(token) {
      const result = await verifier.verify(token);
      if (result.ok) {
        deps.log.info(
          {
            event: EVENT_NAMES.SERVICE_AUTH_VERIFIED,
            issuer: result.issuer,
            service: result.service,
          },
          EVENT_NAMES.SERVICE_AUTH_VERIFIED
        );
      } else {
        deps.log[QUIET_REFUSALS.has(result.code) ? "debug" : "warn"](
          {
            event: EVENT_NAMES.SERVICE_AUTH_REJECTED,
            code: result.code,
            issuer: result.issuer,
            service: result.service,
          },
          EVENT_NAMES.SERVICE_AUTH_REJECTED
        );
      }
      return result;
    },
  };
}
