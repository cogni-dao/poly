// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/service-auth-error`
 * Purpose: Typed error thrown when a service assertion cannot be verified because
 *   the trusted home's JWKS endpoint is unreachable. Maps to HTTP 503 `authz_unavailable`.
 * Scope: Error class only — shared by identity resolver and route wrapper.
 * Invariants: FAIL_CLOSED_503 (never 401 when the home JWKS is unreachable).
 * Side-effects: none
 * @internal
 */

export class ServiceAuthUnavailableError extends Error {
  constructor() {
    super("service assertion could not be verified");
    this.name = "ServiceAuthUnavailableError";
  }
}
