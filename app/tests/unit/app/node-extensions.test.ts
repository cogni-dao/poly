// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/node-extensions`
 * Purpose: Prove Poly's node composition root (`app/src/node-extensions.ts`) over the REAL shared catalog: the quant reads ride the baseline `account:read`
 *   grant, the composition adds only (empty module = baseline unchanged), and the package's SAME_DOOR parity suite passes over Poly's composed set.
 * Scope: Pure composition. No database. Route ids are checked against the real route files.
 * Invariants:
 *   - DECLARE_NEVER_BUILD: Poly builds no grant table; `account:read` and Poly's own `poly.account:write` (story.5037) come out of the catalog as
 *     account-kind, owner-approved permissions.
 *   - ROUTE_IDS_ARE_REAL: every route id the capability lists is the `routeId` of a route file that serves an account-read operation.
 *   - ORDER_NEVER_CHANGES_THE_RESULT: the composed routes do not depend on key order.
 *   - NODE_OWNS_ITS_PREFIX: the capability id starts with `poly.`.
 * Side-effects: filesystem reads (route files)
 * Links: story.0090, task.0205, https://node-template.cognidao.org/knowledge/node-plugin-architecture
 * @internal
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { composeAgentRoutes } from "@cogni/agent-grants";
import {
  buildPermissionCatalog,
  buildRequiresById,
} from "@cogni/agent-grants/host";
import { runSameDoorParity } from "@cogni/agent-grants/same-door-parity";
import { POLY_ACCOUNT_READ_OPERATIONS } from "@cogni/poly-node-contracts";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import {
  nodeExtensions,
  POLY_ACCOUNT_READ_CAPABILITY,
  POLY_ACCOUNT_READ_ROUTE_IDS,
  POLY_ACCOUNT_WRITE_CAPABILITY,
  POLY_ACCOUNT_WRITE_ROUTE_IDS,
  POLY_BACKTEST_RUN_CAPABILITY,
  POLY_BACKTEST_RUN_ROUTE_IDS,
} from "@/node-extensions";

const apiRoot = path.resolve(import.meta.dirname, "../../../src/app");
const contracts = POLY_CORE_TOOL_BUNDLE.map((tool) => tool.contract);
const routes = composeAgentRoutes(nodeExtensions.routes);

// Follow the exported GET binding to its wrapper, including a named facade
// import. A routeId elsewhere in either file is not evidence that GET uses it.
function getRouteId(
	source: string,
	readFacade: (specifier: string) => string | undefined,
): string | undefined {
	const parse = (text: string) =>
		ts.createSourceFile(
			"route.ts",
			text,
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.TS,
		);
  const route = parse(source);
  const exportedInitializer = (file: ts.SourceFile, name: string) => {
    for (const statement of file.statements) {
      if (
        !ts.isVariableStatement(statement) ||
        !statement.modifiers?.some(
          (m) => m.kind === ts.SyntaxKind.ExportKeyword,
        )
      )
        continue;
      const declaration = statement.declarationList.declarations.find(
        (d) => ts.isIdentifier(d.name) && d.name.text === name,
      );
      if (declaration) return declaration.initializer;
    }
    return undefined;
  };
  let handler = exportedInitializer(route, "GET");
  if (handler && ts.isIdentifier(handler)) {
    const localName = handler.text;
    for (const statement of route.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      )
        continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const binding = bindings.elements.find(
        (element) => element.name.text === localName,
      );
      if (!binding) continue;
      const facade = readFacade(statement.moduleSpecifier.text);
      if (!facade) return undefined;
      handler = exportedInitializer(
        parse(facade),
        (binding.propertyName ?? binding.name).text,
      );
      break;
    }
  }
  if (
    !handler ||
    !ts.isCallExpression(handler) ||
    !ts.isIdentifier(handler.expression) ||
    handler.expression.text !== "wrapRouteHandlerWithLogging"
  )
    return undefined;
  const options = handler.arguments[0];
  if (!options || !ts.isObjectLiteralExpression(options)) return undefined;
  const routeId = options.properties.find(
    (p) =>
      ts.isPropertyAssignment(p) &&
      ts.isIdentifier(p.name) &&
      p.name.text === "routeId",
  );
  return routeId &&
    ts.isPropertyAssignment(routeId) &&
    ts.isStringLiteral(routeId.initializer)
    ? routeId.initializer.text
    : undefined;
}

describe("poly node extensions: the quant read is the shared account:read grant", () => {
  it("declares the read, write, and backtest route-only capabilities, prefixed poly.; own scopes are poly.account:write and poly.backtest:run", () => {
    const capabilities = nodeExtensions.routes?.routeOnlyCapabilities ?? {};
    expect(Object.keys(capabilities)).toEqual([
      POLY_ACCOUNT_READ_CAPABILITY,
      POLY_ACCOUNT_WRITE_CAPABILITY,
      POLY_BACKTEST_RUN_CAPABILITY,
    ]);
    expect(POLY_ACCOUNT_READ_CAPABILITY.startsWith("poly.")).toBe(true);
    expect(POLY_ACCOUNT_WRITE_CAPABILITY.startsWith("poly.")).toBe(true);
    expect(POLY_BACKTEST_RUN_CAPABILITY.startsWith("poly.")).toBe(true);
    expect(capabilities[POLY_ACCOUNT_READ_CAPABILITY]?.requires.scope).toBe(
      "account:read",
    );
    expect(capabilities[POLY_ACCOUNT_WRITE_CAPABILITY]?.requires.scope).toBe(
      "poly.account:write",
    );
    expect(capabilities[POLY_BACKTEST_RUN_CAPABILITY]?.requires.scope).toBe(
      "poly.backtest:run",
    );
    expect(nodeExtensions.tools).toBeUndefined();
    expect(nodeExtensions.routes?.sameDoorRoutes).toBeUndefined();
  });

  it("makes account:read declared, account-kind and askable, with the shared words", () => {
    const catalog = buildPermissionCatalog(
      buildRequiresById(
        contracts.map((contract) => ({
          id: contract.name,
          requires: contract.requires,
        })),
      ),
      nodeExtensions.routes,
    );
    expect(catalog.declaredScopes).toContain("account:read");
    expect(catalog.scopeKinds["account:read"]).toBe("account");
    expect(catalog.askableScopes).toContain("account:read");
    const permission = catalog.permissions.find(
      (entry) => entry.scope === "account:read",
    );
    expect(permission?.label).toBe("Read your account data");
  });

  it('makes poly.account:write declared, account-kind and askable, as "Change your account settings" (story.5037)', () => {
    const catalog = buildPermissionCatalog(
      buildRequiresById(
        contracts.map((contract) => ({
          id: contract.name,
          requires: contract.requires,
        })),
      ),
      nodeExtensions.routes,
    );
    expect(catalog.declaredScopes).toContain("poly.account:write");
    expect(catalog.scopeKinds["poly.account:write"]).toBe("account");
    expect(catalog.askableScopes).toContain("poly.account:write");
    const permission = catalog.permissions.find(
      (entry) => entry.scope === "poly.account:write",
    );
    expect(permission?.label).toBe("Change your account settings");
  });

  it("lists the routeId of a real route file for every account write route", () => {
    const files = [
      "api/v1/poly/account/algorithms/route.ts",
      "api/v1/poly/account/settlement/route.ts",
    ];
    const ids = files.flatMap((file) =>
      [
        ...readFileSync(path.join(apiRoot, file), "utf8").matchAll(
          /routeId:\s*"([^"]+)"/g,
        ),
      ].map((match) => match[1]),
    );
    for (const routeId of POLY_ACCOUNT_WRITE_ROUTE_IDS)
      expect(ids, routeId).toContain(routeId);
  });

  it("makes poly.backtest:run declared, node-kind and askable, and lists real backtest routeIds (task.1791071242)", () => {
    const catalog = buildPermissionCatalog(
      buildRequiresById(
        contracts.map((contract) => ({
          id: contract.name,
          requires: contract.requires,
        })),
      ),
      nodeExtensions.routes,
    );
    expect(catalog.declaredScopes).toContain("poly.backtest:run");
    expect(catalog.scopeKinds["poly.backtest:run"]).toBe("node");
    expect(catalog.askableScopes).toContain("poly.backtest:run");
    const permission = catalog.permissions.find(
      (entry) => entry.scope === "poly.backtest:run",
    );
    expect(permission?.label).toBe("Run market-tape backtests");

    const files = [
      "api/v1/poly/backtest/route.ts",
      "api/v1/poly/backtest/[runId]/route.ts",
      "api/v1/poly/backtest/[runId]/stop/route.ts",
      "api/v1/poly/backtest/calibrations/route.ts",
    ];
    const ids = files.flatMap((file) =>
      [
        ...readFileSync(path.join(apiRoot, file), "utf8").matchAll(
          /routeId:\s*"([^"]+)"/g,
        ),
      ].map((match) => match[1]),
    );
    for (const routeId of POLY_BACKTEST_RUN_ROUTE_IDS)
      expect(ids, routeId).toContain(routeId);
  });

  it("keeps every baseline entry and adds only Poly's capability (an empty module changes nothing)", () => {
    const baseline = composeAgentRoutes(undefined);
    expect(Object.keys(routes.sameDoorRoutes)).toEqual(
      Object.keys(baseline.sameDoorRoutes),
    );
    expect(routes.noRouteTwin).toEqual(baseline.noRouteTwin);
    expect(Object.keys(routes.routeOnlyCapabilities).sort()).toEqual(
      [
        ...Object.keys(baseline.routeOnlyCapabilities),
        POLY_ACCOUNT_READ_CAPABILITY,
        POLY_ACCOUNT_WRITE_CAPABILITY,
        POLY_BACKTEST_RUN_CAPABILITY,
      ].sort(),
    );
    for (const [key, value] of Object.entries(baseline.routeOnlyCapabilities))
      expect(routes.routeOnlyCapabilities[key]).toEqual(value);
  });

  it("composes the same set whatever the order of the declaration", () => {
    const capability =
      nodeExtensions.routes?.routeOnlyCapabilities?.[
        POLY_ACCOUNT_READ_CAPABILITY
      ];
    if (!capability) throw new Error("capability missing");
    const reversed = composeAgentRoutes({
      routeOnlyCapabilities: {
        [POLY_ACCOUNT_READ_CAPABILITY]: {
          ...capability,
          routes: [...capability.routes].reverse(),
        },
        ...(nodeExtensions.routes?.routeOnlyCapabilities?.[
          POLY_ACCOUNT_WRITE_CAPABILITY
        ]
          ? {
              [POLY_ACCOUNT_WRITE_CAPABILITY]:
                nodeExtensions.routes.routeOnlyCapabilities[
                  POLY_ACCOUNT_WRITE_CAPABILITY
                ],
            }
          : {}),
      },
    });
    expect(
      [
        ...(reversed.routeOnlyCapabilities[POLY_ACCOUNT_READ_CAPABILITY]
          ?.routes ?? []),
      ].sort(),
    ).toEqual([...POLY_ACCOUNT_READ_ROUTE_IDS].sort());
  });

  it("lists the routeId of a real route file for every published account-read operation", () => {
    for (const operation of POLY_ACCOUNT_READ_OPERATIONS) {
      const file = path.join(
        apiRoot,
        operation.path.replace(/^\/api\//, "api/"),
        "route.ts",
      );
      const source = readFileSync(file, "utf8");
      const routeId = getRouteId(source, (specifier) => {
        if (!specifier.startsWith("@/app/_facades/")) return undefined;
        return readFileSync(
          path.resolve(apiRoot, "..", `${specifier.slice(2)}.ts`),
          "utf8",
        );
      });
      expect(
        POLY_ACCOUNT_READ_ROUTE_IDS as readonly string[],
        `${operation.path} GET must use a registered routeId`,
      ).toContain(routeId);
    }
    expect(POLY_ACCOUNT_READ_ROUTE_IDS).toHaveLength(
      POLY_ACCOUNT_READ_OPERATIONS.length,
    );
  });

  it("follows GET to its named wrapper, rejecting unrelated or disconnected routeIds", () => {
    const facade = `export const actual = wrapRouteHandlerWithLogging({ routeId: "correct" }, handler);\nexport const decoy = wrapRouteHandlerWithLogging({ routeId: "wrong" }, handler);`;
    const read = (specifier: string) =>
      specifier === "facade" ? facade : undefined;
    expect(
      getRouteId(
        `export const GET = wrapRouteHandlerWithLogging({ routeId: "direct" }, handler);`,
        read,
      ),
    ).toBe("direct");
    expect(
      getRouteId(
        `import { actual as get } from "facade"; export const GET = get;`,
        read,
      ),
    ).toBe("correct");
    expect(
      getRouteId(
        `import { decoy as get } from "facade"; export const GET = get;`,
        read,
      ),
    ).toBe("wrong");
    expect(
      getRouteId(
        `import { missing as get } from "facade"; export const GET = get;`,
        read,
      ),
    ).toBeUndefined();
    expect(
      getRouteId(`const routeId = "correct"; export const GET = other;`, read),
    ).toBeUndefined();
  });
});

// The package's SAME_DOOR parity suite over Poly's composed set (task.0205: the node runs it over ITS bundle and ITS routes).
runSameDoorParity({
  describe,
  it,
  expect,
  contracts,
  routes,
  // The package baseline names tools of the node-template bundle that Poly's pinned ai-tools (0.16.0, a train member) does not carry or bind. Each id
  // is listed on purpose; any other baseline or node entry must be a real tool. Adopting the 0.26 train removes this list.
  options: {
    absentBaseline: [
      "core__work_item_update",
      "core__work_item_artifact_record",
      "core__account_credits_read",
    ],
  },
});
