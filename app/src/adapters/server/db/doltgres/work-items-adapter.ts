// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Poly's work-item store: versioned Doltgres content composed with ONE PostgreSQL lease authority
 * (task.1791071023), the node-template shape: `withWorkItemLeases(content, new PostgresWorkItemLeaseAdapter(...))`.
 *
 * ONE_LEASE_AUTHORITY: claims, heartbeats and releases live only in `work_item_leases` (Postgres, service role).
 * Old Doltgres claim columns are history, never read or written. Heartbeat and release never touch Doltgres and
 * require the claim's lease token; a missing or stale token is a conflict that changes nothing.
 *
 * BRIDGE_WRITER_LOCK: the content writer keeps the `bridge` lock protocol and Poly's id floor through the lease
 * cutover (node-template adopt-node-package-release, "Move leases to one authority").
 *
 * ONE_PATCH_ENFORCER (task.0086): every patch commits through the content adapter, which alone enforces the
 * required reason and the pinned cites.
 *
 * BOUNDED_CLAIM_OVERLAY (task.0056): get/list project leases with one `getMany` per page; summary pages and board
 * columns carry no claim fields and never read leases.
 */
import {
  type WorkItemLeasePort,
  type WorkItemQueryPort,
  type WorkItemsPort,
  withWorkItemLeases,
} from "@cogni/work-items";
import {
  DoltgresWorkItemAdapter,
  type DoltgresWorkItemAdapterOptions,
  WorkItemAuthorizationError,
  WorkItemLeaseConflictError,
  WorkItemsBusyError,
} from "@cogni/work-items/adapters/doltgres";
import type { Sql } from "postgres";

export { WorkItemAuthorizationError, WorkItemLeaseConflictError, WorkItemsBusyError };

type Options = Omit<DoltgresWorkItemAdapterOptions, "idFloor" | "logger" | "writerLockProtocol">;

/** The composed store the container wires as both `doltgresWorkItems` and `workItemQuery`. */
export type PolyWorkItemStore = WorkItemsPort & Pick<WorkItemQueryPort, "listRelations">;

export function createPolyWorkItemStore(
  sql: Sql,
  leases: WorkItemLeasePort,
  logger?: DoltgresWorkItemAdapterOptions["logger"],
  options: Options = {},
): PolyWorkItemStore {
  const { rankPolicy, ...restOptions } = options;
  const content = new DoltgresWorkItemAdapter(sql, {
    ...restOptions,
    ...(rankPolicy !== undefined ? { rankPolicy } : {}),
    idFloor: 5000,
    writerLockProtocol: "bridge",
    ...(logger ? { logger } : {}),
  });
  return {
    ...withWorkItemLeases(content, leases),
    listRelations: (id) => content.listRelations(id),
  };
}
