// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/healthchecks`
 * Purpose: Startup healthchecks that fail fast if required infrastructure is missing.
 * Scope: Verifies system tenant billing account exists at startup, and gives readiness a cheap Postgres reach probe.
 * Invariants: SYSTEM_TENANT_STARTUP_CHECK — app must not start without system tenant billing account.
 * Side-effects: IO (database query via ServiceAccountService port; `select 1` on the app-role pool)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/system-tenant.md
 * @public
 */

import { COGNI_SYSTEM_BILLING_ACCOUNT_ID } from "@cogni/node-shared";
import { sql } from "drizzle-orm";

import { getAppDb } from "@/adapters/server/db/drizzle.client";
import type { ServiceAccountService } from "@/ports";

/**
 * Verify the system tenant billing account exists.
 * Per SYSTEM_TENANT_STARTUP_CHECK: fail fast with clear error if missing.
 */
export async function verifySystemTenant(
  serviceAccountService: ServiceAccountService
): Promise<void> {
  const account = await serviceAccountService.getBillingAccountById(
    COGNI_SYSTEM_BILLING_ACCOUNT_ID
  );
  if (!account) {
    throw new Error(
      "FATAL: cogni_system billing account missing. Run migrations."
    );
  }
}

/**
 * Readiness reach probe for Postgres (bug.5093). Runs on the app-role pool, not the
 * service pool: on shared-tier lanes the service pool holds ONE connection that the
 * writer jobs keep busy, so a probe queued behind them ran ~2.8 s of its 3 s budget and
 * a fresh lease failed qualification with 503. The system-tenant invariant stays a
 * startup assertion (`startup-assertions.ts`); readiness proves reach only.
 */
export async function verifyDatabaseReach(): Promise<void> {
  await getAppDb().execute(sql`select 1`);
}

