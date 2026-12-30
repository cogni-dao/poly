// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	LOCKBOX_BOOT_ID,
	MAX_RESULT_BYTES,
	PREVIEW_NON_LOCKBOX_BOOTS,
	parseParityArgs,
	runFixtureParity,
} from "../../../../../scripts/quant/crypto-fair-value-parity";

describe("crypto-fair-value-parity CLI and fixture parity", () => {
	it("parses CLI flags and rejects invalid modes", () => {
		expect(parseParityArgs([])).toEqual({
			mode: "fixture",
			maxEvents: 460,
			maxBarrierEvents: 240,
			outFile: null,
		});
		expect(
			parseParityArgs([
				"--mode",
				"full",
				"--max-events",
				"300",
				"--max-barrier-events",
				"120",
				"--out",
				"/tmp/parity.json",
			]),
		).toEqual({
			mode: "full",
			maxEvents: 300,
			maxBarrierEvents: 120,
			outFile: "/tmp/parity.json",
		});
		expect(() => parseParityArgs(["--mode", "invalid"])).toThrow(
			/invalid --mode/,
		);
	});

	it("proves < 1e-12 evaluator parity, zero event overlap, lockbox exclusion, and compact payload budget", () => {
		expect(PREVIEW_NON_LOCKBOX_BOOTS).not.toContain(LOCKBOX_BOOT_ID);
		const res = runFixtureParity();
		expect(res.mode).toBe("fixture");
		expect(res.lockboxBootExcluded).toBe("cd7425ab858c");
		expect(res.httpErrors).toBe(0);
		expect(res.parity.allUnder1e12).toBe(true);
		expect(res.parity.maxDigitalBaseDiff).toBeLessThan(1e-12);
		expect(res.parity.maxDigitalFwdDiff).toBeLessThan(1e-12);
		expect(res.parity.maxDigitalFundDiff).toBeLessThan(1e-12);
		expect(res.parity.maxBarrierDiff).toBeLessThan(1e-12);
		expect(res.parity.futureCarryRefused).toBe(true);
		expect(res.parity.staleCarryRefused).toBe(true);

		expect(res.digitalSummaries).toHaveLength(3);
		expect(res.barrierSummaries).toHaveLength(2);
		for (const s of [...res.digitalSummaries, ...res.barrierSummaries]) {
			expect(s.overlap).toBe(0);
			expect(s.mBr).not.toBeNull();
			expect(s.mLL).not.toBeNull();
		}

		const bytes = Buffer.byteLength(JSON.stringify(res), "utf8");
		expect(bytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
	});
});
