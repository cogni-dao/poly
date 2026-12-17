// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/write-handlers`
 * Purpose: The terminal feature event of every account write in `POLY_ACCOUNT_WRITE_OPERATIONS` (story.5037).
 * Scope: Binding metadata only. Keyed by the write catalog's id union, so a write descriptor without its event is a compile error.
 * Invariants: EXACTLY_ONE_TERMINAL_EVENT: `executeAccountWrite` is the only emitter of these events.
 * Side-effects: none
 * Links: story.5037, task.1791071047
 * @public
 */

import type { PolyAccountWriteOperationId } from "@cogni/poly-node-contracts";

import { EVENT_NAMES, type EventName } from "@/shared/observability";

export const ACCOUNT_WRITE_TERMINAL_EVENTS: Record<
  PolyAccountWriteOperationId,
  EventName
> = {
  "poly.account.venue-order-cancel.v1":
    EVENT_NAMES.POLY_ACCOUNT_VENUE_ORDER_CANCEL_COMPLETE,
  "poly.account.algorithms-apply.v1":
    EVENT_NAMES.POLY_ACCOUNT_ALGORITHMS_APPLY_COMPLETE,
  "poly.account.copy-setup-apply.v1":
    EVENT_NAMES.POLY_ACCOUNT_COPY_SETUP_APPLY_COMPLETE,
};
