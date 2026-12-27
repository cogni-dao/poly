// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/calibrations`
 * Purpose: HTTP route for reading (`GET`) and server-computing (`POST`) durable
 *   `poly_backtest_calibrations` rows feeding `poly.backtest-accuracy@1`
 *   (task.1791071327, updated in task.1791071375).
 * Scope: Thin HTTP adapter.
 *   - Both `GET` and `POST` use `requireBacktestAccess` (`poly.backtest:run`
 *     bearer or operator session; cookie non-GET enforces same-origin).
 *   - `POST` accepts untrusted references only, gates unverified wallets to
 *     explicit non-prod environments, computes metrics server-side from an
 *     unpatched completed backtest run plus unfiltered Polymarket Data API v2
 *     activity, and stamps `environment`, `calibrationId`, `stalePolicy`,
 *     `policyHash`, `plannerDigest`, and `evaluatedAt` on the server.
 * Links: app/src/adapters/server/db/backtest-calibrations.ts,
 *   app/src/bootstrap/capabilities/backtest-calibration-service.ts,
 *   app/src/features/backtest/calibration-contract.ts
 * @public
 */

import { NextResponse } from "next/server";
import {
	calibrationExists,
	insertBacktestCalibration,
	isLiveCalibrationWallet,
	listBacktestCalibrations,
} from "@/adapters/server/db/backtest-calibrations";
import { requireBacktestAccess } from "@/app/api/v1/poly/backtest/_auth";
import { getSharedSandboxBacktestCapability } from "@/bootstrap/backtest-runtime";
import {
	computeBacktestCalibration,
	isUnverifiedWalletAllowedEnv,
} from "@/bootstrap/capabilities/backtest-calibration-service";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	BacktestCalibrationComputeRequestSchema,
	BacktestCalibrationListResponseSchema,
	type CalibrationAlgorithmId,
	CalibrationAlgorithmIdSchema,
	deriveDeterministicCalibrationId,
} from "@/features/backtest/calibration-contract";
import { EVENT_NAMES } from "@/shared/observability";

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
		const algParam = url.searchParams.get("algorithmId");
		let algorithmId: CalibrationAlgorithmId | undefined;
		if (algParam !== null && algParam !== "") {
			const algParsed = CalibrationAlgorithmIdSchema.safeParse(algParam);
			if (!algParsed.success) {
				return NextResponse.json(
					{ error: "invalid_algorithm_id", message: "unknown algorithmId" },
					{ status: 400, headers: NO_STORE },
				);
			}
			algorithmId = algParsed.data;
		}

		const limitRaw = url.searchParams.get("limit");
		let limit = 20;
		if (limitRaw !== null && limitRaw !== "") {
			if (!/^[0-9]+$/.test(limitRaw)) {
				return NextResponse.json(
					{ error: "invalid_limit", message: "limit must be an integer 1..50" },
					{ status: 400, headers: NO_STORE },
				);
			}
			limit = Number(limitRaw);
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
		const access = await requireBacktestAccess(
			request,
			"poly.backtest.calibrations.write",
			"poly.backtest.calibrations.write",
		);
		if (!access.ok) return access.response;

		let rawBody: unknown;
		try {
			const rawText = await request.text();
			rawBody = JSON.parse(rawText) as unknown;
		} catch {
			return NextResponse.json(
				{ error: "invalid_json", message: "request body must be valid JSON" },
				{ status: 400, headers: NO_STORE },
			);
		}

		const parsed = BacktestCalibrationComputeRequestSchema.safeParse(rawBody);
		if (!parsed.success) {
			return NextResponse.json(
				{ error: "invalid_input", issues: parsed.error.issues },
				{ status: 400, headers: NO_STORE },
			);
		}

		const req = parsed.data;
		const now = new Date();
		if (Date.parse(req.windowEnd) > now.getTime()) {
			return NextResponse.json(
				{
					error: "invalid_input",
					message: "windowEnd must not be in the future",
				},
				{ status: 400, headers: NO_STORE },
			);
		}

		const container = getContainer();
		const environment = container.config.DEPLOY_ENVIRONMENT ?? "unknown";
		const walletLower = req.wallet.trim().toLowerCase();

		// Short 2s DB checks run strictly outside outbound HTTP calls (SHARED_TIER_SERVICE_POOL_MAX = 1).
		let verifiedLiveWallet: boolean;
		try {
			verifiedLiveWallet = await isLiveCalibrationWallet(
				container.serviceDb.$client,
				{
					environment,
					algorithmId: req.algorithmId,
					wallet: walletLower,
				},
			);
		} catch {
			return NextResponse.json(
				{
					error: "calibration_store_unavailable",
					message: "calibration database check failed",
				},
				{ status: 503, headers: NO_STORE },
			);
		}

		if (!verifiedLiveWallet && !isUnverifiedWalletAllowedEnv(environment)) {
			return NextResponse.json(
				{
					error: "wallet_not_registered",
					message:
						"wallet is not registered as an active privy_live wallet for this environment and algorithm",
				},
				{ status: 422, headers: NO_STORE },
			);
		}

		const stalePolicy = !verifiedLiveWallet;
		const calibrationId = deriveDeterministicCalibrationId({
			algorithmId: req.algorithmId,
			armIndex: req.armIndex,
			backtestRunId: req.backtestRunId,
			includeRewardsWindow: req.includeRewardsWindow,
			wallet: walletLower,
			windowStart: req.windowStart,
			windowEnd: req.windowEnd,
		});

		let exists: boolean;
		try {
			exists = await calibrationExists(container.serviceDb.$client, {
				environment,
				calibrationId,
			});
		} catch {
			return NextResponse.json(
				{
					error: "calibration_store_unavailable",
					message: "calibration database check failed",
				},
				{ status: 503, headers: NO_STORE },
			);
		}
		if (exists) {
			return NextResponse.json(
				{
					error: "calibration_exists",
					message: `calibration ${calibrationId} already exists`,
				},
				{ status: 409, headers: NO_STORE },
			);
		}

		const capability = getSharedSandboxBacktestCapability();
		if (!capability) {
			return NextResponse.json(
				{
					error: "sandbox_unavailable",
					message: "SANDBOX_EXECD_TOKEN or sandbox origin is not configured",
				},
				{ status: 503, headers: NO_STORE },
			);
		}

		const computed = await computeBacktestCalibration({
			request: req,
			capability,
			stalePolicy,
			calibrationId,
			signal: request.signal,
			now: () => now,
		});
		if (!computed.ok) {
			return NextResponse.json(
				{ error: computed.error, message: computed.message },
				{ status: computed.status, headers: NO_STORE },
			);
		}

		let inserted: Awaited<ReturnType<typeof insertBacktestCalibration>>;
		try {
			inserted = await insertBacktestCalibration(container.serviceDb.$client, {
				environment,
				input: computed.input,
			});
		} catch {
			return NextResponse.json(
				{
					error: "calibration_store_unavailable",
					message: "calibration database insert failed",
				},
				{ status: 503, headers: NO_STORE },
			);
		}
		if (!inserted.inserted) {
			return NextResponse.json(
				{
					error: "calibration_exists",
					message: `calibration ${calibrationId} already exists`,
				},
				{ status: 409, headers: NO_STORE },
			);
		}

		container.log.info(
			{
				event: EVENT_NAMES.POLY_BACKTEST_CALIBRATION_COMPUTED,
				environment,
				userId: access.userId,
				via: access.via,
				calibrationId: inserted.record.calibrationId,
				backtestRunId: req.backtestRunId,
				armIndex: req.armIndex,
				algorithmId: req.algorithmId,
				wallet: walletLower,
				cohortSha256: inserted.record.cohortSha256,
				policyHash: inserted.record.policyHash,
				stalePolicy: inserted.record.stalePolicy,
				verifiedLiveWallet,
				patched: computed.patched,
				overlapMarkets: inserted.record.overlapMarkets,
				liveSettledMarkets: inserted.record.liveSettledMarkets,
			},
			EVENT_NAMES.POLY_BACKTEST_CALIBRATION_COMPUTED,
		);

		return NextResponse.json(
			{ calibration: inserted.record },
			{ status: 201, headers: NO_STORE },
		);
	},
);
