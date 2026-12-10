// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/work-item-leases`
 * Purpose: Operational work-item lease authority, independent of the versioned Doltgres work-item database (task.1791071023).
 * Scope: Drizzle table definition only. The published `@cogni/work-items/adapters/postgres` adapter owns every query.
 * Invariants: Service-role only: RLS is enabled and forced with no policy, so app-role SQL is denied. Matches node-template `work_item_leases`.
 * Side-effects: none
 * @public
 */
import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const workItemLeases = pgTable("work_item_leases", {
  workItemId: text("work_item_id").primaryKey(),
  principalId: text("principal_id").notNull(),
  runId: text("run_id").notNull(),
  leaseToken: uuid("lease_token").notNull(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastCommand: text("last_command").notNull(),
}).enableRLS();
