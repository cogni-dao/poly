// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@/node-extensions`
 * Purpose: Poly's ONE node composition root for the shared identity plane (https://node-template.cognidao.org/knowledge/node-plugin-architecture): what Poly adds to
 *   the baseline of `@cogni/agent-grants`, declared through `@cogni/extension-kit` and read by `bootstrap/agent-authority.ts`.
 * Scope: Declarations only (data, no code at run time). Three route-only capabilities. (1) Poly's agent-reachable quant and copy-trade reads carry the
 *   shared `account:read` grant ("Read your account data", kind `account`): the account owner approves it on `/profile`, and the delegated SELECT policies
 *   (migration 0093) call the same `agent_has_scope()` the package uses. (2) story.5037: the account-algorithms write route carries Poly's own `poly.account:write`
 *   ("Change your account settings", kind `account`, until Off): the agent may change the account's settings the same as the owner can. The delegated
 *   INSERT/UPDATE policies (migration 0109) test it with `agent_has_scope()` too. (3) task.1791071242: the hosted sandbox backtest routes carry
 *   `poly.backtest:run` ("Run market-tape backtests", kind `node`, `subject: "member"`): bearer agents need a live node role while browser sessions
 *   still require node-admin check in `_auth.ts`.
 * Invariants:
 *   - DECLARE_NEVER_BUILD: Poly builds no grant table. `account:read` is the baseline scope; its `requires` is imported from the
 *     released `core__account_credits_read` contract, never retyped (SCOPE_DECLARED_ONCE: a retyped copy would drift from the shared label). Poly's one
 *     own scope, `poly.account:write`, is declared here and nowhere else (the scope string lives in `@cogni/poly-node-contracts`).
 *   - NODE_OWNS_ITS_PREFIX: Poly's own ids start with `poly.` (capability ids) or `poly__` (tool ids). The capability id below follows the rule.
 *   - ROUTE_IDS_ARE_REAL: every listed route id is the `routeId` of a Poly account-read route file (a unit test reads the files).
 *   - A Poly scope is `poly.`-prefixed and route-only, declared here through `routeOnlyCapabilities`.
 * Side-effects: none
 * Links: story.0090, task.0205, story.5037, https://node-template.cognidao.org/knowledge/grant-account-outside-ai
 * @public
 */

import { defineNodeExtensions } from "@cogni/extension-kit";
import {
	POLY_ACCOUNT_WRITE_SCOPE,
	POLY_BACKTEST_RUN_SCOPE,
} from "@cogni/poly-node-contracts";
import { accountCreditsReadContract } from "@cogni-dao/ai-tools";

/** The `routeId` of every Poly route that serves an account's data under `account:read` (the published account-read operations). */
export const POLY_ACCOUNT_READ_ROUTE_IDS = [
	"poly.research-copy-trade-pnl",
	"poly.research-copy-trade-investigation",
	"poly.research-copy-trade-investigation-evidence",
	"poly.account.algorithms",
	"poly.account.venue_open_orders",
	"poly.account.recent_attempts",
	"poly.copy_trade.orders",
	"poly.account.portfolio-snapshot",
	"poly.account.target_positions",
	"poly.account.market_deltas",
	"poly.account.algorithm_net_pnl",
	"poly.account.maker_ledger_snapshot",
	"poly.account.own_trades",
	"poly.account.maker_order_lifecycle",
	"poly.account.algorithm_failures",
	"poly.account.maker_status",
	"poly.account.active_market_trace",
	"poly.account.settlement",
] as const;

const ACCOUNT_READ_REQUIRES = accountCreditsReadContract.requires;
if (!ACCOUNT_READ_REQUIRES || ACCOUNT_READ_REQUIRES.scope !== "account:read") {
	// Fail loudly: a release that moved the baseline declaration must break the build, never degrade to an undeclared scope.
	throw new Error(
		"node-extensions: core__account_credits_read no longer declares the account:read scope",
	);
}

/** The capability id of Poly's account reads. */
export const POLY_ACCOUNT_READ_CAPABILITY = "poly.account_read" as const;

/**
 * story.5037: the `routeId` of every route that applies an account-settings change (`poly.account.algorithms-apply.v1`).
 * The copy-setup and copy-target routes left with the copy-trade runtime (task.1791071283); existing grants keep their scope strings.
 */
export const POLY_ACCOUNT_WRITE_ROUTE_IDS = [
	"poly.account.algorithms_apply",
	"poly.account.settlement_apply",
] as const;

/** The capability id of Poly's account writes (story.5037). */
export const POLY_ACCOUNT_WRITE_CAPABILITY = "poly.account_write" as const;

/**
 * "Change your account settings": Poly's own route-only, account-kind scope, the write peer of `account:read` (NODE_OWNS_ITS_PREFIX). It
 * means exactly "this agent can change the account's settings, the same as the owner can", with no agent-only limits; money stays bounded
 * by the wallet grant caps every order passes. The account owner turns it On at `/profile`; it lasts until Off, like every account grant.
 * A delegate also needs `account:read`. When node-template carries a shared `account:write`, Poly adopts that name.
 */
export const POLY_ACCOUNT_WRITE_REQUIRES = {
	scope: POLY_ACCOUNT_WRITE_SCOPE,
	kind: "account",
	subject: "member",
	label: "Change your account settings",
	description:
		"Change copy targets and trading settings on this account, like you can.",
} as const;

/**
 * task.1791071242 / task.1791071268 / task.1791071375: route ids for starting, listing, polling,
 * stopping, reading, and computing calibrations for hosted market-tape backtests on `poly-sandbox`.
 */
export const POLY_BACKTEST_RUN_ROUTE_IDS = [
	"poly.backtest.start",
	"poly.backtest.list",
	"poly.backtest.status",
	"poly.backtest.stop",
	"poly.backtest.calibrations.list",
	"poly.backtest.calibrations.write",
	"poly.backtest.research.start",
	"poly.backtest.research.list",
	"poly.backtest.research.status",
	"poly.backtest.research.stop",
] as const;

/** The capability id of Poly's hosted sandbox backtest runner (task.1791071242). */
export const POLY_BACKTEST_RUN_CAPABILITY = "poly.backtest_run" as const;

/**
 * "Run market-tape backtests": node-kind, route-only scope. Approved via `/admin/ai-access` for
 * bearer agents; human browser sessions still require node-admin check in `_auth.ts`.
 */
export const POLY_BACKTEST_RUN_REQUIRES = {
	scope: POLY_BACKTEST_RUN_SCOPE,
	kind: "node",
	subject: "member",
	label: "Run market-tape backtests",
	description:
		"Start, read, and calibrate hosted market-tape backtests on the node sandbox.",
} as const;

export const nodeExtensions = defineNodeExtensions({
	routes: {
		routeOnlyCapabilities: {
			[POLY_ACCOUNT_READ_CAPABILITY]: {
				requires: ACCOUNT_READ_REQUIRES,
				routes: POLY_ACCOUNT_READ_ROUTE_IDS,
			},
			[POLY_ACCOUNT_WRITE_CAPABILITY]: {
				requires: POLY_ACCOUNT_WRITE_REQUIRES,
				routes: POLY_ACCOUNT_WRITE_ROUTE_IDS,
			},
			[POLY_BACKTEST_RUN_CAPABILITY]: {
				requires: POLY_BACKTEST_RUN_REQUIRES,
				routes: POLY_BACKTEST_RUN_ROUTE_IDS,
			},
		},
	},
});
