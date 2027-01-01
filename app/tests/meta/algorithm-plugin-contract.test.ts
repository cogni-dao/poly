// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/meta/algorithm-plugin-contract`
 * Purpose: Mechanically enforce the `app/src/features/algorithms/` plugin layout,
 *   pure planner/barrel invariants, cross-family isolation, `TRADING_IS_GENERIC`,
 *   `capability-plane` isolation, and zero stranded `features/copy-trade` paths
 *   using TypeScript AST analysis in the CI `unit` lane.
 * Scope: Static AST & structural conformance across `app/src/` and `app/tests/`.
 * Links: story.5042, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	ALGORITHM_FAMILY_IDS,
	ALGORITHM_PLUGINS,
	getAlgorithmControlDescriptor,
	getAlgorithmPlugin,
	POLY_ALGORITHM_IDS,
} from "@/features/algorithms";

const APP_ROOT = process.cwd();
const ALGORITHMS_DIR = path.resolve(APP_ROOT, "src/features/algorithms");
const TRADING_DIR = path.resolve(APP_ROOT, "src/features/trading");
const GUARDS_DIR = path.resolve(APP_ROOT, "src/features/assignment-guards");
// Alias or relative paths both count: `@/features/assignment-guards`, `../../assignment-guards`.
const GUARDS_SPECIFIER = /(^@\/features\/|\/)assignment-guards(\/|$)/;
const GUARD_FORBIDDEN_SPECIFIER =
	/(^@\/features\/|\.\.\/)(algorithms|copy-trade)(\/|$)/;
const CAPABILITY_PLANE_DIR = path.resolve(
	APP_ROOT,
	"src/features/capability-plane",
);
const BOOTSTRAP_DIR = path.resolve(APP_ROOT, "src/bootstrap");
const LEGACY_COPY_TRADE_DIR = path.resolve(APP_ROOT, "src/features/copy-trade");
/** story.5052: the one non-family directory, holding market selector plugins. */
const SELECTORS_DIR_NAME = "selectors";
const SELECTORS_DIR = path.join(ALGORITHMS_DIR, SELECTORS_DIR_NAME);

interface ParsedModuleFacts {
	imports: Array<{
		specifier: string;
		namedImports: string[];
		typeOnly: boolean;
	}>;
	impureCalls: string[];
}

function walkTsFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry === "node_modules" || entry === "__arch_probes__") continue;
		const full = path.join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			out.push(...walkTsFiles(full));
		} else if (
			st.isFile() &&
			(entry.endsWith(".ts") || entry.endsWith(".tsx"))
		) {
			out.push(full);
		}
	}
	return out.sort();
}

function parseModuleFacts(fileName: string, source: string): ParsedModuleFacts {
	const sf = ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const imports: Array<{
		specifier: string;
		namedImports: string[];
		typeOnly: boolean;
	}> = [];
	const impureCalls: string[] = [];

	function addImport(
		specifier: string,
		namedImports: string[],
		typeOnly = false,
	) {
		imports.push({ specifier, namedImports, typeOnly });
	}

	function visit(node: ts.Node) {
		if (
			ts.isImportDeclaration(node) &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const named: string[] = [];
			const clause = node.importClause;
			const nb = clause?.namedBindings;
			if (nb && ts.isNamedImports(nb)) {
				for (const el of nb.elements) named.push(el.name.text);
			}
			// Whole-statement `import type` only: `import { type X }` still loads
			// the module at runtime under this repo's compiler settings.
			const typeOnly = clause?.isTypeOnly === true;
			addImport(node.moduleSpecifier.text, named, typeOnly);
		} else if (
			ts.isExportDeclaration(node) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			const named: string[] = [];
			if (node.exportClause && ts.isNamedExports(node.exportClause)) {
				for (const el of node.exportClause.elements) named.push(el.name.text);
			}
			addImport(node.moduleSpecifier.text, named);
		} else if (ts.isCallExpression(node)) {
			const firstArg = node.arguments[0];
			if (
				node.expression.kind === ts.SyntaxKind.ImportKeyword &&
				firstArg &&
				ts.isStringLiteral(firstArg)
			) {
				addImport(firstArg.text, []);
			} else if (ts.isIdentifier(node.expression)) {
				const fn = node.expression.text;
				if (
					fn === "fetch" ||
					fn === "setTimeout" ||
					fn === "setInterval" ||
					fn === "randomUUID"
				) {
					impureCalls.push(`${fn}()`);
				}
			} else if (ts.isPropertyAccessExpression(node.expression)) {
				const target = node.expression.expression;
				const prop = node.expression.name.text;
				if (ts.isIdentifier(target)) {
					if (
						(target.text === "Date" && prop === "now") ||
						(target.text === "Math" && prop === "random") ||
						(target.text === "performance" && prop === "now") ||
						target.text === "console"
					) {
						impureCalls.push(`${target.text}.${prop}()`);
					}
				}
			}
		} else if (
			ts.isNewExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "Date"
		) {
			impureCalls.push("new Date()");
		} else if (
			ts.isPropertyAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "process" &&
			node.name.text === "env"
		) {
			impureCalls.push("process.env");
		}
		ts.forEachChild(node, visit);
	}

	visit(sf);
	return { imports, impureCalls };
}

const PURE_FORBIDDEN_PREFIXES = [
	"@/adapters",
	"@/bootstrap",
	"@/app",
	"@/features/trading",
	"@/features/capability-plane",
	"@/shared/observability",
	"@cogni/db-client",
	"@cogni/db-schema",
	"@cogni/poly-db-schema",
	"drizzle-orm",
	"node:fs",
	"node:net",
	"node:http",
	"node:https",
	"node:child_process",
	"node:process",
] as const;

function findPureModuleViolations(
	fileName: string,
	source: string,
	options: { relativeOnly?: boolean } = {},
): string[] {
	const { imports, impureCalls } = parseModuleFacts(fileName, source);
	const violations = [...impureCalls];
	for (const imp of imports) {
		const spec = imp.specifier;
		if (options.relativeOnly) {
			if (!spec.startsWith("./")) {
				violations.push(`non-relative import: ${spec}`);
			}
			continue;
		}
		if (
			spec === "./runtime" ||
			spec.startsWith("./runtime/") ||
			spec.includes("/runtime")
		) {
			violations.push(`pure-to-runtime import: ${spec}`);
		}
		if (spec === "node:crypto") {
			const bad = imp.namedImports.filter((n) => n !== "createHash");
			if (bad.length > 0 || imp.namedImports.length === 0) {
				violations.push(
					`forbidden node:crypto import: ${bad.join(",") || "*"}`,
				);
			}
			continue;
		}
		if (
			PURE_FORBIDDEN_PREFIXES.some(
				(p) => spec === p || spec.startsWith(`${p}/`),
			)
		) {
			violations.push(`forbidden pure import: ${spec}`);
		}
	}
	return violations;
}

function findCrossFamilyViolations(
	family: string,
	fileName: string,
	source: string,
): string[] {
	const { imports } = parseModuleFacts(fileName, source);
	const violations: string[] = [];
	const otherFamilies = ALGORITHM_FAMILY_IDS.filter((f) => f !== family);
	for (const { specifier } of imports) {
		for (const other of otherFamilies) {
			if (
				specifier === `@/features/algorithms/${other}` ||
				specifier.startsWith(`@/features/algorithms/${other}/`) ||
				specifier === `../${other}` ||
				specifier.startsWith(`../${other}/`) ||
				specifier.startsWith(`../../${other}/`)
			) {
				violations.push(
					`cross-family import (${family} -> ${other}): ${specifier}`,
				);
			}
		}
	}
	return violations;
}

/**
 * story.5052 (market-selector-contract): selectors import no algorithm
 * family, and code outside `selectors/` reaches a selector only through the
 * `selectors` barrel, never a selector's directory or its `rules/`.
 */
function findSelectorViolations(
	inSelectors: boolean,
	fileName: string,
	source: string,
): string[] {
	const { imports } = parseModuleFacts(fileName, source);
	const violations: string[] = [];
	for (const { specifier } of imports) {
		if (inSelectors) {
			// A selector reaches nothing in algorithms/ outside selectors/: no
			// family, and not the root barrel that re-exports the families.
			const leaves = specifier.startsWith(".")
				? !path
						.resolve(path.dirname(fileName), specifier)
						.startsWith(`${SELECTORS_DIR}${path.sep}`)
				: specifier === "@/features/algorithms" ||
					(specifier.startsWith("@/features/algorithms/") &&
						!specifier.startsWith("@/features/algorithms/selectors"));
			if (leaves)
				violations.push(`selector import leaves selectors/: ${specifier}`);
		} else if (/(?:^|\/)selectors\/[^/]+/.test(specifier)) {
			violations.push(`selector internal import: ${specifier}`);
		}
	}
	return violations;
}

function findLayerViolations(
	layer:
		| "algorithms"
		| "trading"
		| "capability-plane"
		| "bootstrap"
		| "assignment-guards",
	fileName: string,
	source: string,
): string[] {
	const { imports } = parseModuleFacts(fileName, source);
	const violations: string[] = [];
	for (const { specifier, typeOnly } of imports) {
		if (layer === "algorithms") {
			if (
				specifier.startsWith("@/adapters") ||
				specifier.startsWith("@/bootstrap") ||
				specifier.startsWith("@/app")
			) {
				violations.push(`algorithms layer violation: ${specifier}`);
			}
			// story.5046 NO_BLEED: an algorithm obeys an injected guard; it imports its types only.
			if (GUARDS_SPECIFIER.test(specifier) && !typeOnly) {
				violations.push(`NO_BLEED violation: ${specifier}`);
			}
		} else if (layer === "assignment-guards") {
			if (GUARD_FORBIDDEN_SPECIFIER.test(specifier)) {
				violations.push(`GUARD_IS_GENERIC violation: ${specifier}`);
			}
		} else if (layer === "trading") {
			if (
				specifier.startsWith("@/features/algorithms") ||
				specifier.startsWith("@/features/copy-trade")
			) {
				violations.push(`TRADING_IS_GENERIC violation: ${specifier}`);
			}
		} else if (layer === "capability-plane") {
			if (
				/^@\/features\/algorithms\/[^/]+\/(?:planner|runtime)(?:\/|$)/.test(
					specifier,
				)
			) {
				violations.push(
					`capability-plane algorithm internal import: ${specifier}`,
				);
			}
		} else if (layer === "bootstrap") {
			if (/^@\/features\/algorithms\/[^/]+\/planner(?:\/|$)/.test(specifier)) {
				violations.push(`bootstrap planner internal import: ${specifier}`);
			}
		}
	}
	return violations;
}

function computeGitTreeSha1Digest(paths: readonly string[]): string {
	const seen = new Set<string>();
	const toEntry = (file: string, name: string) => {
		const stat = statSync(file);
		if (!stat.isFile()) {
			throw new Error(`digest dir must stay flat: ${file}`);
		}
		if (seen.has(name)) {
			throw new Error(`duplicate digest file name: ${name}`);
		}
		seen.add(name);
		const data = readFileSync(file);
		const blob = createHash("sha1")
			.update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]))
			.digest();
		const mode = stat.mode & 0o111 ? "100755" : "100644";
		return {
			name,
			bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`), blob]),
		};
	};
	const entries = paths.flatMap((entryPath) => {
		if (statSync(entryPath).isFile()) {
			return [toEntry(entryPath, path.basename(entryPath))];
		}
		return readdirSync(entryPath).map((name) =>
			toEntry(path.join(entryPath, name), name),
		);
	});
	entries.sort((a, b) =>
		Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
	);
	const body = Buffer.concat(entries.map((entry) => entry.bytes));
	return createHash("sha1")
		.update(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]))
		.digest("hex");
}

function computeSha256ContentDigest(
	entries: ReadonlyArray<{ name: string; data: Buffer }>,
): string {
	const seen = new Set<string>();
	const sorted = [...entries].sort((a, b) =>
		Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
	);
	const hash = createHash("sha256");
	for (const entry of sorted) {
		if (seen.has(entry.name)) {
			throw new Error(`duplicate digest file name: ${entry.name}`);
		}
		seen.add(entry.name);
		hash.update(entry.name, "utf8");
		hash.update("\0");
		hash.update(entry.data);
		hash.update("\0");
	}
	return `sha256:${hash.digest("hex")}`;
}

function readFlatDirBuffers(
	paths: readonly string[],
): Array<{ name: string; data: Buffer }> {
	return paths.flatMap((entryPath) => {
		if (statSync(entryPath).isFile()) {
			return [
				{ name: path.basename(entryPath), data: readFileSync(entryPath) },
			];
		}
		return readdirSync(entryPath).map((name) => {
			const file = path.join(entryPath, name);
			const stat = statSync(file);
			if (!stat.isFile()) {
				throw new Error(`digest dir must stay flat: ${file}`);
			}
			return { name, data: readFileSync(file) };
		});
	});
}

function extractExportedPlannerDigests(
	fileName: string,
	source: string,
): Array<{ name: string; literalValue: string | null }> {
	const sf = ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const found: Array<{ name: string; literalValue: string | null }> = [];
	for (const stmt of sf.statements) {
		if (!ts.isVariableStatement(stmt)) continue;
		const isExported = stmt.modifiers?.some(
			(m) => m.kind === ts.SyntaxKind.ExportKeyword,
		);
		if (!isExported) continue;
		for (const decl of stmt.declarationList.declarations) {
			if (!ts.isIdentifier(decl.name)) continue;
			if (!/PLANNER_DIGEST$/.test(decl.name.text)) continue;
			const init = decl.initializer;
			const unwrapped =
				init && ts.isAsExpression(init) ? init.expression : init;
			const literalValue =
				unwrapped &&
				(ts.isStringLiteral(unwrapped) ||
					ts.isNoSubstitutionTemplateLiteral(unwrapped))
					? unwrapped.text
					: null;
			found.push({ name: decl.name.text, literalValue });
		}
	}
	return found;
}

const ENV_FORK_MODE_IDENTIFIERS = new Set([
	"executionMode",
	"venue",
	"venueKind",
	"resolvedVenue",
	"mode",
]);
const ENV_FORK_EQUALITY_OPERATORS = new Set([
	ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.EqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsToken,
]);
const ENV_FORK_LITERALS = new Set(["paper", "live"]);

function unwrapModeIdentifier(node: ts.Expression): string | null {
	if (ts.isIdentifier(node)) return node.text;
	if (ts.isPropertyAccessExpression(node)) return node.name.text;
	return null;
}

function findEnvForkViolations(
	fileName: string,
	source: string,
): { modeForks: string[]; envReads: string[] } {
	const sf = ts.createSourceFile(
		fileName,
		source,
		ts.ScriptTarget.Latest,
		true,
		fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const modeForks: string[] = [];
	const envReads: string[] = [];
	const lineOf = (node: ts.Node) =>
		sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

	function visit(node: ts.Node) {
		if (
			ts.isBinaryExpression(node) &&
			ENV_FORK_EQUALITY_OPERATORS.has(node.operatorToken.kind)
		) {
			const leftLit =
				ts.isStringLiteral(node.left) && ENV_FORK_LITERALS.has(node.left.text)
					? node.left.text
					: null;
			const rightLit =
				ts.isStringLiteral(node.right) && ENV_FORK_LITERALS.has(node.right.text)
					? node.right.text
					: null;
			const leftName = unwrapModeIdentifier(node.left);
			const rightName = unwrapModeIdentifier(node.right);
			if (
				(rightLit && leftName && ENV_FORK_MODE_IDENTIFIERS.has(leftName)) ||
				(leftLit && rightName && ENV_FORK_MODE_IDENTIFIERS.has(rightName))
			) {
				modeForks.push(`L${lineOf(node)}: ${node.getText(sf)}`);
			}
		} else if (
			ts.isPropertyAccessExpression(node) &&
			(node.name.text === "NODE_ENV" || node.name.text === "DEPLOY_ENVIRONMENT")
		) {
			envReads.push(`L${lineOf(node)}: ${node.getText(sf)}`);
		} else if (
			ts.isElementAccessExpression(node) &&
			ts.isStringLiteral(node.argumentExpression) &&
			(node.argumentExpression.text === "NODE_ENV" ||
				node.argumentExpression.text === "DEPLOY_ENVIRONMENT")
		) {
			envReads.push(`L${lineOf(node)}: ${node.getText(sf)}`);
		} else if (
			ts.isIdentifier(node) &&
			(node.text === "NODE_ENV" || node.text === "DEPLOY_ENVIRONMENT")
		) {
			const p = node.parent;
			const isPropertyName =
				(ts.isPropertyAccessExpression(p) && p.name === node) ||
				(ts.isPropertySignature(p) && p.name === node) ||
				(ts.isPropertyAssignment(p) && p.name === node);
			if (!isPropertyName) {
				envReads.push(`L${lineOf(node)}: ${node.text}`);
			}
		}
		ts.forEachChild(node, visit);
	}

	visit(sf);
	return { modeForks, envReads };
}

describe("Poly algorithm plugin layout and AST enforcement", () => {
	it("AST guards reject synthetic boundary violations and accept legitimate modules", () => {
		expect(
			findPureModuleViolations(
				"plan.ts",
				'import { createHash } from "node:crypto";\nimport type { Foo } from "./types";\nexport const x = 1;',
			),
		).toEqual([]);

		expect(
			findPureModuleViolations(
				"plan.ts",
				'import { db } from "@/adapters/server/db";\nimport { createOrderLedger } from "@/features/trading";\nconst t = Date.now();\nconst e = process.env.FOO;',
			),
		).toEqual([
			"Date.now()",
			"process.env",
			"forbidden pure import: @/adapters/server/db",
			"forbidden pure import: @/features/trading",
		]);

		expect(
			findPureModuleViolations("definition.ts", 'export * from "./runtime";'),
		).toEqual(["pure-to-runtime import: ./runtime"]);

		expect(
			findCrossFamilyViolations(
				"late-settle",
				"runtime.ts",
				'import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";',
			),
		).toEqual([
			"cross-family import (late-settle -> market-maker): @/features/algorithms/market-maker",
		]);

		const ruleFile = path.join(
			SELECTORS_DIR,
			"market-ranker/rules/rank-markets.ts",
		);
		expect(
			findSelectorViolations(
				true,
				ruleFile,
				'import { DEFAULT_MARKET_MAKER_CONFIG } from "../../../market-maker";\nimport { hashCanonical } from "@/features/algorithms";\nimport { x } from "../../../index";\nimport type { Y } from "./types";',
			),
		).toEqual([
			"selector import leaves selectors/: ../../../market-maker",
			"selector import leaves selectors/: @/features/algorithms",
			"selector import leaves selectors/: ../../../index",
		]);

		expect(
			findSelectorViolations(
				false,
				"lane.ts",
				'import { rankMarkets } from "@/features/algorithms/selectors/market-ranker/rules/rank-markets";\nimport { MARKET_RANKER_VERSION } from "@/features/algorithms/selectors";',
			),
		).toEqual([
			"selector internal import: @/features/algorithms/selectors/market-ranker/rules/rank-markets",
		]);

		expect(
			findLayerViolations(
				"trading",
				"order-ledger.ts",
				'import { evaluateAlgorithm } from "@/features/algorithms";',
			),
		).toEqual(["TRADING_IS_GENERIC violation: @/features/algorithms"]);

		expect(
			findLayerViolations(
				"assignment-guards",
				"guard.ts",
				'import { evaluateAlgorithm } from "@/features/algorithms";',
			),
		).toEqual(["GUARD_IS_GENERIC violation: @/features/algorithms"]);

		expect(
			findLayerViolations(
				"algorithms",
				"lane.ts",
				'import { createAssignmentRiskGuard } from "@/features/assignment-guards";\nimport type { AssignmentRiskGuard } from "@/features/assignment-guards";\nimport { type AssignmentRiskReading } from "@/features/assignment-guards";\nimport { slotCapacityUsd } from "../../../assignment-guards/limits";',
			),
		).toEqual([
			"NO_BLEED violation: @/features/assignment-guards",
			"NO_BLEED violation: @/features/assignment-guards",
			"NO_BLEED violation: ../../../assignment-guards/limits",
		]);

		expect(
			findLayerViolations(
				"assignment-guards",
				"guard.ts",
				'import { evaluateAlgorithm } from "../algorithms/runtime";',
			),
		).toEqual(["GUARD_IS_GENERIC violation: ../algorithms/runtime"]);

		expect(
			findLayerViolations(
				"bootstrap",
				"market-maker-quote.job.ts",
				'import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";',
			),
		).toEqual([
			"bootstrap planner internal import: @/features/algorithms/market-maker/planner/plan",
		]);

		expect(
			findLayerViolations(
				"capability-plane",
				"algorithm-control-handler.ts",
				'import { startMakerControlRuntime } from "@/features/algorithms/market-maker/runtime";',
			),
		).toEqual([
			"capability-plane algorithm internal import: @/features/algorithms/market-maker/runtime",
		]);
	});

	it("pins the algorithm families to market-maker, late-settle, rewards-maker, metar-lock, weather-parity, and macro-parity; copy trading cannot return as a family (task.1791071283)", () => {
		expect([...ALGORITHM_FAMILY_IDS].sort()).toEqual([
			"late-settle",
			"macro-parity",
			"market-maker",
			"metar-lock",
			"rewards-maker",
			"weather-parity",
		]);
		expect([...POLY_ALGORITHM_IDS].sort()).toEqual([
			"poly.late-settle",
			"poly.macro-parity",
			"poly.market-maker.two-sided",
			"poly.metar-lock",
			"poly.rewards-maker",
			"poly.weather-parity",
		]);
		expect(
			readdirSync(ALGORITHMS_DIR)
				.filter((name) =>
					statSync(path.join(ALGORITHMS_DIR, name)).isDirectory(),
				)
				.filter((name) => !name.startsWith("__") && name !== SELECTORS_DIR_NAME)
				.sort(),
		).toEqual([
			"late-settle",
			"macro-parity",
			"market-maker",
			"metar-lock",
			"rewards-maker",
			"weather-parity",
		]);
		expect(existsSync(path.join(ALGORITHMS_DIR, "copy-trade"))).toBe(false);
		expect(existsSync(path.join(APP_ROOT, "src/features/wallet-watch"))).toBe(
			false,
		);
	});

	it("registers all family plugins and control descriptors, failing closed on unknowns", () => {
		expect(Object.keys(ALGORITHM_PLUGINS).sort()).toEqual(
			[...ALGORITHM_FAMILY_IDS].sort(),
		);
		expect(Object.isFrozen(ALGORITHM_PLUGINS)).toBe(true);
		expect(Object.keys(ALGORITHM_DEFINITIONS).sort()).toEqual(
			[...POLY_ALGORITHM_IDS].sort(),
		);
		for (const id of POLY_ALGORITHM_IDS) {
			const ctrl = getAlgorithmControlDescriptor(id);
			expect(ctrl).toBeDefined();
			expect(ALGORITHM_FAMILY_IDS).toContain(ctrl?.family);
		}
		expect(getAlgorithmPlugin("unknown-family")).toBeUndefined();
		expect(getAlgorithmControlDescriptor("poly.nonexistent")).toBeUndefined();
		expect(getAlgorithmControlDescriptor("poly.late-settle")).toMatchObject({
			family: "late-settle",
			controlSurface: "lane_assignment",
			supportsAccountWrite: false,
		});
		expect(
			getAlgorithmControlDescriptor("poly.market-maker.two-sided"),
		).toMatchObject({
			family: "market-maker",
			controlSurface: "account_algorithm_control",
			capabilityIds: [
				"poly.account.algorithms.v1",
				"poly.account.algorithms-apply.v1",
			],
			supportsAccountWrite: true,
		});
		expect(getAlgorithmControlDescriptor("poly.metar-lock")).toMatchObject({
			family: "metar-lock",
			controlSurface: "account_algorithm_control",
			capabilityIds: [
				"poly.account.algorithms.v1",
				"poly.account.algorithms-apply.v1",
			],
			supportsAccountWrite: true,
		});
		expect(getAlgorithmControlDescriptor("poly.weather-parity")).toMatchObject({
			family: "weather-parity",
			controlSurface: "account_algorithm_control",
			capabilityIds: [
				"poly.account.algorithms.v1",
				"poly.account.algorithms-apply.v1",
			],
			supportsAccountWrite: true,
		});
		expect(getAlgorithmControlDescriptor("poly.macro-parity")).toMatchObject({
			family: "macro-parity",
			controlSurface: "account_algorithm_control",
			capabilityIds: [
				"poly.account.algorithms.v1",
				"poly.account.algorithms-apply.v1",
			],
			supportsAccountWrite: true,
		});
	});

	it("every family directory under features/algorithms/ conforms to the required plugin structure", () => {
		const dirs = readdirSync(ALGORITHMS_DIR)
			.filter((name) => {
				if (name.startsWith("__")) return false;
				if (name === SELECTORS_DIR_NAME) return false;
				return statSync(path.join(ALGORITHMS_DIR, name)).isDirectory();
			})
			.sort();
		expect(dirs).toEqual([...ALGORITHM_FAMILY_IDS].sort());

		for (const family of dirs) {
			const familyDir = path.join(ALGORITHMS_DIR, family);
			expect(existsSync(path.join(familyDir, "index.ts"))).toBe(true);
			expect(existsSync(path.join(familyDir, "definition.ts"))).toBe(true);
			expect(existsSync(path.join(familyDir, "control.ts"))).toBe(true);
			expect(existsSync(path.join(familyDir, "runtime/index.ts"))).toBe(true);
			const plannerFiles = walkTsFiles(path.join(familyDir, "planner"));
			expect(plannerFiles.length).toBeGreaterThan(0);
		}
	});

	it("enforces zero I/O and pure imports on contract, registry, pure barrels, definitions, controls, market traces, and planners", () => {
		const rootPureFiles = [
			"index.ts",
			"contract.ts",
			"registry.ts",
			"market-trace-types.ts",
			"market-trace-position.ts",
			"market-trace-svg.ts",
		].map((f) => path.join(ALGORITHMS_DIR, f));
		for (const file of rootPureFiles) {
			const src = readFileSync(file, "utf8");
			expect(findPureModuleViolations(file, src), file).toEqual([]);
		}

		// Client-safe trace modules must have zero `node:*` imports (not even `node:crypto`).
		for (const clientSafeName of [
			"market-trace-types.ts",
			"market-trace-position.ts",
			"market-trace-svg.ts",
		]) {
			const file = path.join(ALGORITHMS_DIR, clientSafeName);
			const src = readFileSync(file, "utf8");
			const { imports } = parseModuleFacts(file, src);
			const nodeImports = imports.filter((imp) =>
				imp.specifier.startsWith("node:"),
			);
			expect(nodeImports, clientSafeName).toEqual([]);
		}

		for (const family of ALGORITHM_FAMILY_IDS) {
			const familyDir = path.join(ALGORITHMS_DIR, family);
			for (const pureEntry of ["index.ts", "definition.ts", "control.ts"]) {
				const file = path.join(familyDir, pureEntry);
				const src = readFileSync(file, "utf8");
				expect(findPureModuleViolations(file, src), file).toEqual([]);
			}
			const reasonClassesFile = path.join(familyDir, "reason-classes.ts");
			if (existsSync(reasonClassesFile)) {
				const src = readFileSync(reasonClassesFile, "utf8");
				expect(
					findPureModuleViolations(reasonClassesFile, src),
					reasonClassesFile,
				).toEqual([]);
			}
			const traceFile = path.join(familyDir, "market-trace.ts");
			const hasTraceProjector = Object.values(
				ALGORITHM_PLUGINS[family].definitions,
			).some((def) => typeof def?.projectMarketTrace === "function");
			expect(existsSync(traceFile), traceFile).toBe(true);
			expect(
				hasTraceProjector,
				`${family} must wire projectMarketTrace on at least one definition`,
			).toBe(true);
			const src = readFileSync(traceFile, "utf8");
			expect(findPureModuleViolations(traceFile, src), traceFile).toEqual([]);
			const plannerDir = path.join(familyDir, "planner");
			for (const file of walkTsFiles(plannerDir)) {
				const src = readFileSync(file, "utf8");
				expect(
					findPureModuleViolations(file, src, {
						relativeOnly:
							family === "market-maker" ||
							family === "metar-lock" ||
							family === "rewards-maker" ||
							family === "weather-parity" ||
							family === "macro-parity",
					}),
					file,
				).toEqual([]);
			}
			if (family === "metar-lock") {
				const postTroughFile = path.join(familyDir, "post-trough.ts");
				expect(existsSync(postTroughFile), postTroughFile).toBe(true);
				expect(
					findPureModuleViolations(
						postTroughFile,
						readFileSync(postTroughFile, "utf8"),
						{ relativeOnly: true },
					),
					postTroughFile,
				).toEqual([]);
				const postTroughSchemaFile = path.join(
					familyDir,
					"post-trough-schema.ts",
				);
				expect(existsSync(postTroughSchemaFile), postTroughSchemaFile).toBe(
					true,
				);
				expect(
					findPureModuleViolations(
						postTroughSchemaFile,
						readFileSync(postTroughSchemaFile, "utf8"),
					),
					postTroughSchemaFile,
				).toEqual([]);
			}
		}
	});

	it("keeps market selectors pure, family-free, flat-ruled, and reached only through their barrel (story.5052)", () => {
		const selectorFiles = walkTsFiles(SELECTORS_DIR);
		expect(selectorFiles.length).toBeGreaterThan(0);
		for (const file of selectorFiles) {
			const src = readFileSync(file, "utf8");
			const isRule = file.split(path.sep).includes("rules");
			expect(
				findPureModuleViolations(file, src, { relativeOnly: isRule }),
				file,
			).toEqual([]);
			expect(findSelectorViolations(true, file, src), file).toEqual([]);
		}
		for (const selector of readdirSync(SELECTORS_DIR)) {
			const rulesDir = path.join(SELECTORS_DIR, selector, "rules");
			if (!existsSync(rulesDir)) continue;
			for (const entry of readdirSync(rulesDir)) {
				expect(
					statSync(path.join(rulesDir, entry)).isFile(),
					`${rulesDir} must stay flat`,
				).toBe(true);
			}
		}
		const outsideFiles = [
			...["index.ts", "contract.ts", "registry.ts"].map((f) =>
				path.join(ALGORITHMS_DIR, f),
			),
			...[
				...ALGORITHM_FAMILY_IDS.map((f) => path.join(ALGORITHMS_DIR, f)),
				BOOTSTRAP_DIR,
				CAPABILITY_PLANE_DIR,
				TRADING_DIR,
				path.resolve(APP_ROOT, "src/adapters"),
				path.resolve(APP_ROOT, "src/app"),
			].flatMap((root) => walkTsFiles(root)),
		];
		for (const file of outsideFiles) {
			const src = readFileSync(file, "utf8");
			expect(findSelectorViolations(false, file, src), file).toEqual([]);
		}
	});

	it("enforces no cross-family imports and hexagonal boundaries across algorithms, trading, capability-plane, and bootstrap", () => {
		for (const family of ALGORITHM_FAMILY_IDS) {
			const familyDir = path.join(ALGORITHMS_DIR, family);
			for (const file of walkTsFiles(familyDir)) {
				const src = readFileSync(file, "utf8");
				expect(findCrossFamilyViolations(family, file, src), file).toEqual([]);
				expect(findLayerViolations("algorithms", file, src), file).toEqual([]);
			}
		}

		for (const file of walkTsFiles(TRADING_DIR)) {
			const src = readFileSync(file, "utf8");
			expect(findLayerViolations("trading", file, src), file).toEqual([]);
		}

		for (const file of walkTsFiles(GUARDS_DIR)) {
			const src = readFileSync(file, "utf8");
			expect(findLayerViolations("assignment-guards", file, src), file).toEqual(
				[],
			);
		}

		for (const file of walkTsFiles(CAPABILITY_PLANE_DIR)) {
			const src = readFileSync(file, "utf8");
			expect(findLayerViolations("capability-plane", file, src), file).toEqual(
				[],
			);
		}

		for (const file of walkTsFiles(BOOTSTRAP_DIR)) {
			const src = readFileSync(file, "utf8");
			expect(findLayerViolations("bootstrap", file, src), file).toEqual([]);
		}
	});

	it("enforces REGISTRY_IS_THE_ONLY_PLANNER_SEAM against direct planner calls in runtimes and bootstrap", () => {
		const rawPlanners = [
			"planMirrorFromFill",
			"planPositionGapBook",
			"planLateSettle",
			"planTwoSidedQuotes",
			"planRewardsMakerQuotes",
			"planMetarLockOrders",
			"planMetarDailyLowOrders",
			"planWeatherParityOrders",
			"planMacroParityOrders",
		];
		const checkRoots = [
			...ALGORITHM_FAMILY_IDS.map((f) =>
				path.join(ALGORITHMS_DIR, f, "runtime"),
			),
			BOOTSTRAP_DIR,
		];
		for (const dir of checkRoots) {
			for (const file of walkTsFiles(dir)) {
				const rel = path.relative(APP_ROOT, file);
				const src = readFileSync(file, "utf8");
				const { imports } = parseModuleFacts(file, src);
				for (const imp of imports) {
					for (const raw of rawPlanners) {
						if (!imp.namedImports.includes(raw)) continue;
						// Documented exception: market-maker/runtime/runtime.ts frameCancels() synchronous pre-check.
						const isAllowedFramePrecheck =
							rel ===
								"src/features/algorithms/market-maker/runtime/runtime.ts" &&
							raw === "planTwoSidedQuotes";
						expect(
							isAllowedFramePrecheck,
							`Direct raw planner import ${raw} in ${rel}`,
						).toBe(true);
					}
				}
			}
		}
	});

	it("requires every exported *PLANNER_DIGEST to be a real file-content digest, never static literals (task.1791071362)", () => {
		// Synthetic checks: mutation sensitivity and rejection of hashCanonical({...}).
		const baseEntries = [
			{ name: "plan.ts", data: Buffer.from("export const a = 1;\n") },
			{ name: "rank.ts", data: Buffer.from("export const b = 2;\n") },
		];
		const mutatedEntries = [
			{ name: "plan.ts", data: Buffer.from("export const a = 2;\n") },
			{ name: "rank.ts", data: Buffer.from("export const b = 2;\n") },
		];
		const d1 = computeSha256ContentDigest(baseEntries);
		const d2 = computeSha256ContentDigest(mutatedEntries);
		expect(d1).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(d2).not.toBe(d1);
		expect(
			extractExportedPlannerDigests(
				"runtime.ts",
				'export const FOO_PLANNER_DIGEST = hashCanonical({ id: "x" });',
			),
		).toEqual([{ name: "FOO_PLANNER_DIGEST", literalValue: null }]);

		type DigestSpec = {
			exportName: string;
			file: string;
			compute: () => string;
			pattern: RegExp;
		};
		const manifest: Record<string, DigestSpec[]> = {
			"market-maker": [
				{
					exportName: "MARKET_MAKER_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"market-maker/runtime/planner-digest.ts",
					),
					// Preserves existing 40-char git tree SHA-1 pinned by live calibration windows.
					compute: () =>
						computeGitTreeSha1Digest([
							path.join(ALGORITHMS_DIR, "market-maker/planner"),
							path.join(SELECTORS_DIR, "market-ranker/rules"),
						]),
					pattern: /^[a-f0-9]{40}$/,
				},
				{
					exportName: "MARKET_MAKER_REWARDS_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"market-maker/runtime/planner-digest.ts",
					),
					// 40-char flat git tree SHA-1 over planner, rewards overlay, pricing-regime-classifier.ts, and rewards-ranker rules.
					compute: () =>
						computeGitTreeSha1Digest([
							path.join(ALGORITHMS_DIR, "market-maker/planner"),
							path.join(ALGORITHMS_DIR, "market-maker/rewards-overlay.ts"),
							path.join(
								APP_ROOT,
								"src/features/market-features/pricing-regime-classifier.ts",
							),
							path.join(SELECTORS_DIR, "rewards-ranker/rules"),
						]),
					pattern: /^[a-f0-9]{40}$/,
				},
				{
					exportName: "MARKET_MAKER_V3_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"market-maker/runtime/planner-digest.ts",
					),
					// 40-char flat git tree SHA-1 over planner, v3-intelligent.ts, pricing-regime-classifier.ts, and market-ranker rules.
					compute: () =>
						computeGitTreeSha1Digest([
							path.join(ALGORITHMS_DIR, "market-maker/planner"),
							path.join(ALGORITHMS_DIR, "market-maker/v3-intelligent.ts"),
							path.join(
								APP_ROOT,
								"src/features/market-features/pricing-regime-classifier.ts",
							),
							path.join(SELECTORS_DIR, "market-ranker/rules"),
						]),
					pattern: /^[a-f0-9]{40}$/,
				},
				{
					exportName: "MARKET_MAKER_OSCILLATOR_CYCLE_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"market-maker/runtime/planner-digest.ts",
					),
					// 40-char flat git tree SHA-1 over planner, v3-intelligent.ts, logit-oscillator-cycle-maker.ts, pricing-regime-classifier.ts, and market-ranker rules.
					compute: () =>
						computeGitTreeSha1Digest([
							path.join(ALGORITHMS_DIR, "market-maker/planner"),
							path.join(ALGORITHMS_DIR, "market-maker/v3-intelligent.ts"),
							path.join(
								ALGORITHMS_DIR,
								"market-maker/logit-oscillator-cycle-maker.ts",
							),
							path.join(
								APP_ROOT,
								"src/features/market-features/pricing-regime-classifier.ts",
							),
							path.join(SELECTORS_DIR, "market-ranker/rules"),
						]),
					pattern: /^[a-f0-9]{40}$/,
				},
			],
			"rewards-maker": [
				{
					exportName: "REWARDS_MAKER_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"rewards-maker/runtime/planner-digest.ts",
					),
					compute: () =>
						computeSha256ContentDigest(
							readFlatDirBuffers([
								path.join(ALGORITHMS_DIR, "rewards-maker/planner"),
								path.join(ALGORITHMS_DIR, "rewards-maker/regime-gate.ts"),
								path.join(
									APP_ROOT,
									"src/features/market-features/pricing-regime-classifier.ts",
								),
								path.join(SELECTORS_DIR, "rewards-ranker/rules"),
							]),
						),
					pattern: /^sha256:[a-f0-9]{64}$/,
				},
			],
			"metar-lock": [
				{
					exportName: "METAR_LOCK_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"metar-lock/runtime/planner-digest.ts",
					),
					compute: () =>
						computeSha256ContentDigest(
							readFlatDirBuffers([
								path.join(ALGORITHMS_DIR, "metar-lock/planner"),
								path.join(SELECTORS_DIR, "metar-weather-ranker/rules"),
							]),
						),
					pattern: /^sha256:[a-f0-9]{64}$/,
				},
				{
					exportName: "METAR_LOCK_POST_TROUGH_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"metar-lock/runtime/post-trough-digest.ts",
					),
					compute: () =>
						computeSha256ContentDigest(
							readFlatDirBuffers([
								path.join(ALGORITHMS_DIR, "metar-lock/post-trough.ts"),
								path.join(ALGORITHMS_DIR, "metar-lock/planner"),
								path.join(SELECTORS_DIR, "metar-weather-ranker/rules"),
								path.join(
									SELECTORS_DIR,
									"metar-weather-ranker/daily-low-guard.ts",
								),
							]),
						),
					pattern: /^sha256:[a-f0-9]{64}$/,
				},
			],
			"weather-parity": [
				{
					exportName: "WEATHER_PARITY_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"weather-parity/runtime/planner-digest.ts",
					),
					compute: () =>
						computeSha256ContentDigest(
							readFlatDirBuffers([
								path.join(ALGORITHMS_DIR, "weather-parity/planner"),
								path.join(SELECTORS_DIR, "weather-parity-ranker/rules"),
							]),
						),
					pattern: /^sha256:[a-f0-9]{64}$/,
				},
			],
			"macro-parity": [
				{
					exportName: "MACRO_PARITY_PLANNER_DIGEST",
					file: path.join(
						ALGORITHMS_DIR,
						"macro-parity/runtime/planner-digest.ts",
					),
					compute: () =>
						computeSha256ContentDigest(
							readFlatDirBuffers([
								path.join(ALGORITHMS_DIR, "macro-parity/planner"),
								path.join(SELECTORS_DIR, "macro-parity-ranker/rules"),
							]),
						),
					pattern: /^sha256:[a-f0-9]{64}$/,
				},
			],
		};

		for (const family of ALGORITHM_FAMILY_IDS) {
			const runtimeDir = path.join(ALGORITHMS_DIR, family, "runtime");
			const discovered: Array<{
				file: string;
				name: string;
				literalValue: string | null;
			}> = [];
			for (const file of walkTsFiles(runtimeDir)) {
				const src = readFileSync(file, "utf8");
				for (const item of extractExportedPlannerDigests(file, src)) {
					discovered.push({ file, ...item });
				}
			}
			const specs = manifest[family];
			if (!specs) {
				expect(
					discovered,
					`${family} exports an unregistered *PLANNER_DIGEST`,
				).toEqual([]);
				continue;
			}
			for (const spec of specs) {
				const match = discovered.find(
					(item) => item.file === spec.file && item.name === spec.exportName,
				);
				expect(
					match,
					`Expected ${spec.exportName} literal export in ${path.relative(APP_ROOT, spec.file)}`,
				).toBeDefined();
				expect(match?.literalValue).not.toBeNull();
				expect(match?.literalValue).toMatch(spec.pattern);
				expect(match?.literalValue).toBe(spec.compute());
			}
			expect(discovered).toHaveLength(specs.length);
		}
	});

	it("enforces NO_ENV_FORK in planners/selectors and ratchets bug.5259 baseline in runtimes/quote jobs (task.1791071362)", () => {
		// Synthetic checks: catches mode/venue/env forks, ignores sports lifecyclePhase/admissionStage.
		expect(
			findEnvForkViolations(
				"sample.ts",
				[
					'if (executionMode === "paper") {}',
					'if (deps.mode !== "live") {}',
					'if (venueKind === "paper") {}',
					'if (resolvedVenue === "live") {}',
					"const e = process.env.NODE_ENV;",
					"const d = env.DEPLOY_ENVIRONMENT;",
					'if (lifecyclePhase === "live") {}',
					'if (admissionStage === "live") {}',
					'if (entryPhase === "live") {}',
					'if (stage === "live") {}',
				].join("\n"),
			),
		).toEqual({
			modeForks: [
				'L1: executionMode === "paper"',
				'L2: deps.mode !== "live"',
				'L3: venueKind === "paper"',
				'L4: resolvedVenue === "live"',
			],
			envReads: ["L5: process.env.NODE_ENV", "L6: env.DEPLOY_ENVIRONMENT"],
		});

		const zeroAllowlistFiles = [
			...ALGORITHM_FAMILY_IDS.flatMap((family) =>
				walkTsFiles(path.join(ALGORITHMS_DIR, family, "planner")),
			),
			path.join(ALGORITHMS_DIR, "metar-lock/post-trough.ts"),
			...walkTsFiles(SELECTORS_DIR),
		];
		for (const file of zeroAllowlistFiles) {
			const rel = path.relative(APP_ROOT, file);
			const result = findEnvForkViolations(file, readFileSync(file, "utf8"));
			expect(result.modeForks, `${rel} mode/venue fork`).toEqual([]);
			expect(result.envReads, `${rel} env read`).toEqual([]);
		}

		// bug.5259 ratcheting baseline at origin/main efe58f34d.
		const baselineModeForkCounts: Record<string, number> = {
			"src/features/algorithms/market-maker/runtime/lane/lane.ts": 1,
			"src/features/algorithms/market-maker/runtime/maker-control-runtime.ts": 3,
			"src/features/algorithms/market-maker/runtime/maker-stop-recovery.ts": 4,
			"src/features/algorithms/rewards-maker/runtime/control-runtime.ts": 6,
			"src/bootstrap/jobs/market-maker-quote.job.ts": 1,
			"src/bootstrap/jobs/rewards-maker-quote.job.ts": 1,
			"src/bootstrap/jobs/market-maker-sources.ts": 1,
		};
		const jobsDir = path.join(BOOTSTRAP_DIR, "jobs");
		const quoteJobFiles = readdirSync(jobsDir)
			.filter(
				(name) =>
					/-quote.*\.ts$/.test(name) || name === "market-maker-sources.ts",
			)
			.sort()
			.map((name) => path.join(jobsDir, name));
		const ratchetedFiles = [
			...ALGORITHM_FAMILY_IDS.flatMap((family) =>
				walkTsFiles(path.join(ALGORITHMS_DIR, family, "runtime")),
			),
			...quoteJobFiles,
		];
		for (const file of ratchetedFiles) {
			const rel = path.relative(APP_ROOT, file);
			const result = findEnvForkViolations(file, readFileSync(file, "utf8"));
			expect(result.envReads, `${rel} env read`).toEqual([]);
			const allowed = baselineModeForkCounts[rel] ?? 0;
			expect(
				result.modeForks.length,
				`${rel} exceeded bug.5259 mode/venue fork baseline (${allowed}): ${result.modeForks.join(", ")}`,
			).toBeLessThanOrEqual(allowed);
		}
	});

	it("retires features/copy-trade/, the copy-trade family and wallet-watch, and leaves zero stale imports across src, tests, and app/scripts", () => {
		expect(existsSync(LEGACY_COPY_TRADE_DIR)).toBe(false);
		const stalePattern =
			/(?:@\/features\/copy-trade|src\/features\/copy-trade|@\/features\/algorithms\/copy-trade|@\/features\/wallet-watch|@\/features\/trading\/maker-|@\/features\/capability-plane\/maker-control-store)/;
		const scanDirs = [
			path.resolve(APP_ROOT, "src"),
			path.resolve(APP_ROOT, "tests"),
			path.resolve(APP_ROOT, "scripts"),
		];
		const selfFile = path.resolve(
			APP_ROOT,
			"tests/meta/algorithm-plugin-contract.test.ts",
		);
		for (const dir of scanDirs) {
			for (const file of walkTsFiles(dir)) {
				if (file === selfFile) continue;
				const src = readFileSync(file, "utf8");
				const { imports } = parseModuleFacts(file, src);
				for (const imp of imports) {
					expect(
						stalePattern.test(imp.specifier),
						`Stale legacy import ${imp.specifier} in ${path.relative(APP_ROOT, file)}`,
					).toBe(false);
				}
			}
		}
	});
});
