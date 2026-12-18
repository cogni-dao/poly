// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Transport for `poly.paper-experiment.arm-metrics.v1` (task.1791071148): the owner, or the
 * reader a live publication names, reads one paper-only account's paper aggregates. Transport
 * binding only: authorization, isolation, output validation and the single terminal event
 * live in the executor.
 */

import { paperArmMetricsGet } from "@/app/_facades/poly/paper-arm-metrics.server";

export const dynamic = "force-dynamic";
export const GET = paperArmMetricsGet;
