// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ONE_CAP_LAYER (bug.5197, poly-algorithm-principles-expert): every loss,
 * capital or spend limit is a `risk` field its owner sets through
 * `poly.account:write`. No source file may give one a number: not a preset, a
 * lane constant, a UI default or a guard constant.
 */
const SRC = path.resolve(__dirname, "../../src");
const RISK_FIELD_NUMBER =
	/["']?\b(lossBudgetUsd|maxOpenCostUsd|nightLossStopUsd|loss_budget_usd|max_open_cost_usd|night_loss_stop_usd)\b["']?\s*(?::|=|\?\?)\s*["']?-?\d/;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) return sourceFiles(full);
		return /\.(ts|tsx)$/.test(name) ? [full] : [];
	});
}

describe("ONE_CAP_LAYER", () => {
	it("no source file assigns a number to a guard risk field", () => {
		const offenders = sourceFiles(SRC).filter((file) =>
			RISK_FIELD_NUMBER.test(readFileSync(file, "utf8")),
		);
		expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
	});
});
