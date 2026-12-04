// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/poly-order-routing`
 * Purpose: The ONE order-routing config object (bug.5080). Every executor factory (the container,
 *   the wallet-refresh route, the manual-close route) and the mirror pipeline take their routing
 *   switches from here, so a switch is read in one place and cannot drift between construction sites.
 * Scope: Reads `serverEnv()` and returns an immutable object. No logging, no IO.
 * Invariants:
 *   - V2_PLACEMENT_SWITCH — `v2PlacementEnabled` mirrors `POLY_V2_PLACEMENT_ENABLED` (default true;
 *     an empty value reads as the default). It gates only NEW Protocol V2 opening orders; closes
 *     and exits are never gated.
 * Side-effects: none
 * Links: work/items/bug.5080, .cogni/workloads/poly.yaml
 * @internal
 */

import { serverEnv } from "@/shared/env/server-env";

export interface PolyOrderRoutingConfig {
  readonly v2PlacementEnabled: boolean;
}

export function getPolyOrderRoutingConfig(): PolyOrderRoutingConfig {
  return { v2PlacementEnabled: serverEnv().POLY_V2_PLACEMENT_ENABLED };
}
