// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/maker-only-guard`
 * Purpose: Keep every fee-paying (taker) Polymarket order behind one reviewed opt-in (maker-only-placement, task.1791071040).
 * Scope: Static scan of app, package and graph source; no runtime IO beyond reading files.
 * Invariants: The taker opt-in key appears only in the shared predicate and CLOB adapter (which read it), the trade executor (the owner's manual exit, exactly once) and the light-leg take intent (the maker's one take site, exactly once; task.1791071183). SDK market-order calls appear only in the CLOB adapter. A new taker path fails CI until it is reviewed and allowlisted here.
 * Side-effects: reads source files
 * Links: packages/poly-market-provider/src/adapters/polymarket/polymarket.clob.adapter.ts, https://poly.cognidao.org/knowledge/maker-only-placement
 * @internal
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;

const CLOB_ADAPTER =
	"packages/poly-market-provider/src/adapters/polymarket/polymarket.clob.adapter.ts";
const SHARED_PREDICATE =
	"packages/poly-market-provider/src/adapters/post-only.ts";
const TRADE_EXECUTOR = "app/src/bootstrap/capabilities/poly-trade-executor.ts";
const TAKE_INTENT = "app/src/features/trading/light-leg-take-intent.ts";

/** Only these files may set the opt-in: the owner exit and the maker's take site. */
const OPT_IN_SETTERS = new Set([TRADE_EXECUTOR, TAKE_INTENT]);
/** Only these files may read the opt-in. */
const OPT_IN_FILES = new Set([
	CLOB_ADAPTER,
	SHARED_PREDICATE,
	...OPT_IN_SETTERS,
]);
/** The only file that may call the SDK's market-order methods. */
const MARKET_CALL_FILES = new Set([CLOB_ADAPTER]);

const OPT_IN_KEY = /\ballow_?taker\b/i;
const OPT_IN_SET = /\ballow_?taker\b["'\]]*\s*:\s*(?:true|!0|!!)/i;
const OPT_IN_ASSIGN = /\ballow_?taker\b["'\]]*\s*=\s*(?:true|!0|!!)/i;
const MARKET_CALL = /\b(?:placeMarketOrder|createAndPostMarketOrder)\s*\(/;

function stripComments(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function violations(path: string, text: string): string[] {
	const code = stripComments(text);
	const out: string[] = [];
	if (!OPT_IN_FILES.has(path) && OPT_IN_KEY.test(code)) {
		out.push(`${path}: taker opt-in outside the owner exit`);
	}
	if (
		!OPT_IN_SETTERS.has(path) &&
		(OPT_IN_SET.test(code) || OPT_IN_ASSIGN.test(code))
	) {
		out.push(`${path}: taker opt-in set outside the owner exit`);
	}
	if (!MARKET_CALL_FILES.has(path) && MARKET_CALL.test(code)) {
		out.push(`${path}: market-order call outside the CLOB adapter`);
	}
	return out;
}

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist" || name.startsWith(".")) {
			continue;
		}
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
		else if (/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(name)) out.push(path);
	}
	return out;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function scannedRoots(): string[] {
	const nested = (parent: string) =>
		isDirectory(join(REPO_ROOT, parent))
			? readdirSync(join(REPO_ROOT, parent)).map((name) =>
					join(REPO_ROOT, parent, name, "src"),
				)
			: [];
	return [
		join(REPO_ROOT, "app/src"),
		join(REPO_ROOT, "graphs/src"),
		join(REPO_ROOT, "scripts"),
		join(REPO_ROOT, "sidecars"),
		...nested("packages"),
		...nested("services"),
	].filter(isDirectory);
}

describe("maker-only-placement guard", () => {
	it("flags planted taker opt-ins and market calls, including disguised ones", () => {
		const planted = [
			"const intent = { attributes: { allow_taker: true } };",
			"intent.attributes.allow_taker = true;",
			'const a = { ["allow_taker"]: true };',
			"sell({ allowTaker: !0 });",
			"/* note */ sell({ allowTaker: true });",
			"await client.createAndPostMarketOrder(order, opts, type);",
			"await v2.placeMarketOrder({ side: 'BUY' });",
		];
		for (const line of planted) {
			expect(violations("app/src/features/x.ts", line)).not.toEqual([]);
		}
		expect(
			violations(SHARED_PREDICATE, "const x = { allow_taker: true };"),
		).not.toEqual([]);
		expect(
			violations(
				SHARED_PREDICATE,
				"const x = attributes?.allow_taker !== true;",
			),
		).toEqual([]);
	});

	it("ignores comments and accepts a maker order", () => {
		expect(
			violations(
				"app/src/features/x.ts",
				"// never set allow_taker: true here\n/** allowTaker: true */\nplaceOrder({ attributes: { placement: 'limit' } });",
			),
		).toEqual([]);
	});

	it("allows a taker order only in the owner's manual exit", () => {
		const offenders = scannedRoots()
			.flatMap(sourceFiles)
			.map((path) => relative(REPO_ROOT, path))
			.flatMap((path) =>
				violations(path, readFileSync(join(REPO_ROOT, path), "utf8")),
			);
		expect(offenders).toEqual([]);
	});

	it("checks the shared predicate reads the opt-in without setting it", () => {
		const predicate = stripComments(
			readFileSync(join(REPO_ROOT, SHARED_PREDICATE), "utf8"),
		);
		expect(OPT_IN_KEY.test(predicate)).toBe(true);
		expect(OPT_IN_SET.test(predicate)).toBe(false);
		expect(OPT_IN_ASSIGN.test(predicate)).toBe(false);
	});

	it("keeps one opt-in in the owner exit and one in the take site", () => {
		for (const path of OPT_IN_SETTERS) {
			const code = stripComments(readFileSync(join(REPO_ROOT, path), "utf8"));
			const sets = code.split("\n").filter((line) => OPT_IN_SET.test(line));
			expect(sets).toHaveLength(1);
		}
	});
});
