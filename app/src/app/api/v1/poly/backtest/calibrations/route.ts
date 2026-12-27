// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/calibrations`
 * Purpose: HTTP route for reading (`GET`) and admin-publishing (`POST`) durable
 *   `poly_backtest_calibrations` rows feeding `poly.backtest-accuracy@1`
 *   (task.1791071327, Rev 3).
 * Scope: Thin HTTP adapter.
 *   - `GET`: `requireBacktestAccess` (`poly.backtest:run` or node admin).
 *   - `POST`: `requireBacktestAdmin` (node admin only; zero `authorizeRoute`
 *     call so research agents cannot forge KPI rows).
 *   - `environment` is server-stamped from `DEPLOY_ENVIRONMENT ?? "unknown"`.
 * Links: app/src/adapters/server/db/backtest-calibrations.ts,
 *   app/src/features/backtest/calibration-contract.ts
 * @public
 */

import { NextResponse } from "next/server";
import {
	insertBacktestCalibration,
	listBacktestCalibrations,
} from "@/adapters/server/db/backtest-calibrations";
import {
	requireBacktestAccess,
	requireBacktestAdmin,
} from "@/app/api/v1/poly/backtest/_auth";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestCalibrationInputSchema,
	BacktestCalibrationListResponseSchema,
	type CalibrationAlgorithmId,
	CalibrationAlgorithmIdSchema,
} from "@/features/backtest/calibration-contract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.calibrations.list", auth: { mode: "none" } },
	async (_ctx, request) => {
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.calibrations.list",
			"poly.backtest.calibrations.list",
		);
		if (!access.ok) return access.response;

		const url = new URL(request.url);
		const rawAlg = url.searchParams.get("algorithmId");
		let algorithmId: CalibrationAlgorithmId | undefined;
		if (rawAlg !== null && rawAlg !== "") {
			const parsedAlg = CalibrationAlgorithmIdSchema.safeParse(rawAlg);
			if (!parsedAlg.success) {
				return NextResponse.json(
					{
						error: "invalid_algorithm_id",
						message:
							"algorithmId must be poly.market-maker.two-sided or poly.rewards-maker",
					},
					{ status: 400, headers: NO_STORE },
				);
			}
			algorithmId = parsedAlg.data;
		}

		const rawLimit = url.searchParams.get("limit");
		let limit = 20;
		if (rawLimit !== null && rawLimit !== "") {
			if (!/^[0-9]+$/.test(rawLimit)) {
				return NextResponse.json(
					{ error: "invalid_limit", message: "limit must be an integer 1..50" },
					{ status: 400, headers: NO_STORE },
				);
			}
			limit = Number(rawLimit);
			if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
				return NextResponse.json(
					{ error: "invalid_limit", message: "limit must be an integer 1..50" },
					{ status: 400, headers: NO_STORE },
				);
			}
		}

		const container = getContainer();
		const calibrations = await listBacktestCalibrations(
			container.serviceDb.$client,
			{
				environment: container.config.DEPLOY_ENVIRONMENT ?? "unknown",
				...(algorithmId ? { algorithmId } : {}),
				limit,
			},
		);
		return NextResponse.json(
			BacktestCalibrationListResponseSchema.parse({ calibrations }),
			{ status: 200, headers: NO_STORE },
		);
	},
);

export const POST = wrapRouteHandlerWithLogging(
	{ routeId: "poly.backtest.calibrations.write", auth: { mode: "none" } },
	async (_ctx, request) => {
		const access = await requireBacktestAdmin(
			request,
			"poly.backtest.calibrations.write",
		);
		if (!access.ok) return access.response;

		let rawBody: unknown;
		try {
			rawBody = await request.json();
		} catch {
			return NextResponse.json(
				{ error: "invalid_json", message: "request body must be valid JSON" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const parsed = BacktestCalibrationInputSchema.safeParse(rawBody);
		if (!parsed.success) {
			return NextResponse.json(
				{ error: "invalid_input", issues: parsed.error.issues },
				{ status: 400, headers: NO_STORE },
			);
		}

		const container = getContainer();
		const inserted = await insertBacktestCalibration(
			container.serviceDb.$client,
			{
				environment: container.config.DEPLOY_ENVIRONMENT ?? "unknown",
				input: parsed.data,
			},
		);
		if (!inserted.inserted) {
			return NextResponse.json(
				{
					error: "calibration_exists",
					message: `calibration ${parsed.data.calibrationId} already exists`,
				},
				{ status: 409, headers: NO_STORE },
			);
		}
		return NextResponse.json(
			{ calibration: inserted.record },
			{ status: 201, headers: NO_STORE },
		);
	},
);
