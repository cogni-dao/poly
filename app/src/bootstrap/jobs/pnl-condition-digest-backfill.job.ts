// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/pnl-condition-digest-backfill.job`
 * Purpose: One-shot job-leader walker draining `pnl_condition_digest IS NULL`
 *   on `poly_copy_trade_fills` via `service_poly` (`BYPASSRLS`) after Stage A
 *   (task.1791071044).
 * Scope: Wiring + bounded retry only; `backfillPnlConditionDigest` owns SQL.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started via `startBackgroundJobs` under job leader
 *     election; `shouldRetry` rechecks leadership epoch before every retry.
 *   - SHARED_POOL_FRIENDLY: uses 2s batch statement timeout + inter-batch pause
 *     so shared `serviceMax = 1` pools never starve maker control calls.
 *   - TIMERS_UNREF: backoff timers unref so Vitest / build workers exit cleanly.
 * Side-effects: DB writes via `serviceDb`; structured logs.
 * Links: src/features/wallet-analysis/server/pnl-condition-digest-backfill.ts,
 *   https://poly.cognidao.org/work/items/task.1791071044
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	backfillPnlConditionDigest,
	type PnlDigestBackfillDb,
} from "@/features/wallet-analysis/server/pnl-condition-digest-backfill";
import { EVENT_NAMES } from "@/shared/observability/events";

export const PNL_DIGEST_BACKFILL_MAX_RETRIES = 5;
export const PNL_DIGEST_BACKFILL_RETRY_BASE_DELAY_MS = 60_000;

export type PnlDigestBackfillStopFn = () => void;

export interface PnlDigestBackfillJobDeps {
	db: PnlDigestBackfillDb;
	logger: LoggerPort;
	shouldRetry?: () => boolean;
	maxRetries?: number;
	retryBaseDelayMs?: number;
	batchSize?: number;
	pauseMs?: number;
	statementTimeoutMs?: number;
}

function backoffSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export function startPnlDigestBackfill(
	deps: PnlDigestBackfillJobDeps,
): PnlDigestBackfillStopFn {
	const log = deps.logger.child({ component: "pnl-digest-backfill-job" });
	const controller = new AbortController();
	const maxRetries = deps.maxRetries ?? PNL_DIGEST_BACKFILL_MAX_RETRIES;
	const baseDelayMs =
		deps.retryBaseDelayMs ?? PNL_DIGEST_BACKFILL_RETRY_BASE_DELAY_MS;
	const shouldRetry = deps.shouldRetry ?? (() => true);

	log.info(
		{
			event: EVENT_NAMES.POLY_PNL_DIGEST_BACKFILL_START,
			max_retries: maxRetries,
		},
		"pnl_condition_digest backfill starting",
	);

	void (async () => {
		for (let attempt = 0; ; attempt += 1) {
			const startedAt = Date.now();
			let failure: string;
			try {
				const result = await backfillPnlConditionDigest(deps.db, {
					logger: deps.logger,
					signal: controller.signal,
					...(deps.batchSize !== undefined
						? { batchSize: deps.batchSize }
						: {}),
					...(deps.pauseMs !== undefined ? { pauseMs: deps.pauseMs } : {}),
					...(deps.statementTimeoutMs !== undefined
						? { statementTimeoutMs: deps.statementTimeoutMs }
						: {}),
				});
				if (result.completed) {
					log.info(
						{
							event: EVENT_NAMES.POLY_PNL_DIGEST_BACKFILL_COMPLETE,
							attempt,
							updated: result.updated,
							batches: result.batches,
							passes: result.passes,
							duration_ms: Date.now() - startedAt,
						},
						"pnl_condition_digest backfill complete",
					);
					return;
				}
				if (controller.signal.aborted || result.aborted) {
					log.info(
						{
							event: EVENT_NAMES.POLY_PNL_DIGEST_BACKFILL_STOPPED,
							attempt,
							updated: result.updated,
						},
						"pnl_condition_digest backfill stopped mid-run",
					);
					return;
				}
				failure = `incomplete after ${result.passes} passes (${result.batches} batches, ${result.updated} updated)`;
			} catch (err: unknown) {
				failure = err instanceof Error ? err.message : String(err);
			}

			log.error(
				{
					event: EVENT_NAMES.POLY_PNL_DIGEST_BACKFILL_FAILED,
					attempt,
					duration_ms: Date.now() - startedAt,
					err: failure,
				},
				"pnl_condition_digest backfill run failed",
			);

			if (
				controller.signal.aborted ||
				attempt >= maxRetries ||
				!shouldRetry()
			) {
				return;
			}
			const delayMs = baseDelayMs * 2 ** attempt;
			await backoffSleep(delayMs, controller.signal);
			if (controller.signal.aborted || !shouldRetry()) {
				log.info(
					{
						event: EVENT_NAMES.POLY_PNL_DIGEST_BACKFILL_STOPPED,
						attempt: attempt + 1,
					},
					"pnl_condition_digest backfill retry stopped on leadership loss",
				);
				return;
			}
		}
	})();

	return () => {
		controller.abort(new Error("pnl_condition_digest backfill stopped"));
	};
}
