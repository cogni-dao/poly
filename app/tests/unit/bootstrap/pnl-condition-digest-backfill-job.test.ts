// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/pnl-condition-digest-backfill-job`
 * Purpose: Prove `startPnlDigestBackfill` stops on completion, retries with
 *   exponential backoff on failure/incomplete runs, and respects `shouldRetry`
 *   leadership checks and `stop()` cancellation (task.1791071044).
 * Scope: Job wiring with mocked `backfillPnlConditionDigest` and fake timers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	PNL_DIGEST_BACKFILL_MAX_RETRIES,
	PNL_DIGEST_BACKFILL_RETRY_BASE_DELAY_MS,
	startPnlDigestBackfill,
} from "@/bootstrap/jobs/pnl-condition-digest-backfill.job";
import {
	backfillPnlConditionDigest,
	type PnlDigestBackfillResult,
} from "@/features/wallet-analysis/server/pnl-condition-digest-backfill";

vi.mock(
	"@/features/wallet-analysis/server/pnl-condition-digest-backfill",
	() => ({
		backfillPnlConditionDigest: vi.fn(),
	}),
);

const backfillMock = vi.mocked(backfillPnlConditionDigest);
const MINUTE = 60_000;

function makeLogger() {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: vi.fn(),
	};
	logger.child.mockReturnValue(logger);
	return logger;
}

function okResult(
	overrides: Partial<PnlDigestBackfillResult> = {},
): PnlDigestBackfillResult {
	return {
		completed: true,
		aborted: false,
		updated: 10,
		batches: 1,
		passes: 1,
		...overrides,
	};
}

describe("pnl-condition-digest backfill job", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		backfillMock.mockReset();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("stops immediately after a completed run", async () => {
		const logger = makeLogger();
		backfillMock.mockResolvedValue(okResult());
		const stop = startPnlDigestBackfill({
			db: {} as never,
			logger: logger as never,
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(backfillMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60 * MINUTE);
		expect(backfillMock).toHaveBeenCalledTimes(1);
		stop();
	});

	it("retries incomplete or failed runs with backoff and stops on leadership loss", async () => {
		const logger = makeLogger();
		let leader = true;
		backfillMock
			.mockRejectedValueOnce(new Error("transient"))
			.mockResolvedValueOnce(okResult({ completed: false, updated: 0 }))
			.mockResolvedValueOnce(okResult());

		const stop = startPnlDigestBackfill({
			db: {} as never,
			logger: logger as never,
			shouldRetry: () => leader,
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(backfillMock).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(backfillMock).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(backfillMock).toHaveBeenCalledTimes(3);

		leader = false;
		await vi.advanceTimersByTimeAsync(60 * MINUTE);
		expect(backfillMock).toHaveBeenCalledTimes(3);
		stop();
	});

	it("aborts retry backoff when stop() is called", async () => {
		const logger = makeLogger();
		backfillMock.mockRejectedValue(new Error("down"));
		const stop = startPnlDigestBackfill({
			db: {} as never,
			logger: logger as never,
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(backfillMock).toHaveBeenCalledTimes(1);
		stop();
		await vi.advanceTimersByTimeAsync(
			PNL_DIGEST_BACKFILL_RETRY_BASE_DELAY_MS *
				2 ** PNL_DIGEST_BACKFILL_MAX_RETRIES,
		);
		expect(backfillMock).toHaveBeenCalledTimes(1);
	});
});
