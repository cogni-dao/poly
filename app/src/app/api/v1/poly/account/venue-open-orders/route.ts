// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Bind the authenticated, read-only venue observation facade. */
import { venueOpenOrdersGet } from "@/app/_facades/poly/venue-open-orders.server";

export const dynamic = "force-dynamic";
export const GET = venueOpenOrdersGet;
