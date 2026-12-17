// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/account/maker-risk-exposure/route`
 * Purpose: Expose the account-authorized maker risk exposure capability.
 * Scope: HTTP binding only; the facade composes the capability plane and resources.
 * Invariants: The deployment environment is resolved on the server.
 * Side-effects: PostgreSQL reads via the account-read executor.
 * Links: https://poly.cognidao.org/work/items/task.1791071122
 * @public
 */
import { makerRiskExposureGet } from "@/app/_facades/poly/maker-risk-exposure.server";

export const dynamic = "force-dynamic";
export const GET = makerRiskExposureGet;
