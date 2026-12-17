// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account-write.v1.contract`
 * Purpose: The pure account-WRITE operation catalog of the capability plane (story.5037). The write peer of
 *   `poly.capability-plane.v1.contract`: one descriptor defines a write capability once, and every actor (owner session, approved
 *   external agent) is a client of the same descriptor and the same handler.
 * Scope: Pure metadata only: zod schemas and plain literals. No handler, no database, no env, no container.
 * Invariants:
 *   - CAPABILITY_DEFINED_ONCE: a write capability's id, input, output and scope live here only.
 *   - ROUTE_ONLY_ACCOUNT_SCOPE: a write scope is a `poly.`-prefixed, route-only, account-kind scope declared in `app/src/node-extensions.ts`
 *     (NODE_OWNS_ITS_PREFIX). A delegated caller needs that scope AND `account:read` (Postgres UPDATE needs the row visible).
 *   - INPUT_NAMES_THE_ACCOUNT: every write takes `billing_account_id` on the wire (`accountFrom: "input"`); a write never resolves the
 *     account from the caller (SUBJECT_IS_NOT_CALLER).
 *   - GENERATED_DISCOVERY: discovery, handler binding and terminal events derive from `POLY_ACCOUNT_WRITE_OPERATIONS`.
 * Side-effects: none
 * Links: story.5037, task.1791071047, https://poly.cognidao.org/knowledge/capability-plane-contract, https://poly.cognidao.org/knowledge/copy-setup-write-capability
 * @public
 */

import { z } from "zod";
import { polyAccountCopySetupApplyOperation } from "./poly.account.copy-setup-apply.v1.contract";
import {
	PolyAccountAlgorithmsApplyInputSchema,
	PolyAccountAlgorithmsApplyOutputSchema,
} from "./poly.account-algorithms.v1.contract";

/** "Change your account settings": the write peer of `account:read`, approved by the account owner on `/profile`, until Off. */
export const POLY_ACCOUNT_WRITE_SCOPE = "poly.account:write" as const;

/** Every write scope a write descriptor may require. Task.1791071048 adds `poly.test-order:place`. */
export type AccountWriteScope = typeof POLY_ACCOUNT_WRITE_SCOPE;

/** HTTP verbs a write may be published under. */
export type AccountWriteMethod = "POST";

/** A single account-write capability, defined once. Pure metadata; the handler is bound app-locally. */
export type AccountWriteOperation<
	TInput extends z.ZodTypeAny = z.ZodTypeAny,
	TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> = {
	/** Stable, versioned capability id. Also keys the terminal feature event. */
	readonly id: string;
	/** One-line human/agent description published through discovery. */
	readonly summary: string;
	/** Request schema. Parsed before authorization; never trusted raw. */
	readonly input: TInput;
	/** Response schema. Validated after the handler, before the response. */
	readonly output: TOutput;
	/** The write scope a delegated principal must hold, beside `account:read`. */
	readonly requiredScope: AccountWriteScope;
	readonly method: AccountWriteMethod;
	readonly path: string;
	/** Always false: a write runs in a read-write transaction. */
	readonly readOnly: false;
	/** Writes always name the account on the wire. */
	readonly accountFrom: "input";
};

/** Identity helper that pins a descriptor to {@link AccountWriteOperation} while preserving its literal types. */
export function defineAccountWriteOperation<
	const TOperation extends AccountWriteOperation,
>(operation: TOperation): TOperation {
	return operation;
}

/**
 * `POST /api/v1/poly/account/copy-setup`: create, tune or disable one copy target (capability A, task.1791071047).
 * @deprecated Legacy copy-target write endpoint; will fold into `/api/v1/poly/account/algorithms` in a follow-up.
 */
export const polyAccountWriteCopySetupApplyOperation =
	defineAccountWriteOperation({
		...polyAccountCopySetupApplyOperation,
		summary: `[DEPRECATED] ${polyAccountCopySetupApplyOperation.summary} (planned migration to /api/v1/poly/account/algorithms)`,
		requiredScope: POLY_ACCOUNT_WRITE_SCOPE,
		method: "POST",
		path: "/api/v1/poly/account/copy-setup",
		readOnly: false,
		accountFrom: "input",
	});

export const polyAccountWriteAlgorithmsOperation = defineAccountWriteOperation({
	id: "poly.account.algorithms-apply.v1",
	summary:
		"Configure, enable, or disable an account algorithm assignment (default disabled)",
	input: PolyAccountAlgorithmsApplyInputSchema,
	output: PolyAccountAlgorithmsApplyOutputSchema,
	requiredScope: POLY_ACCOUNT_WRITE_SCOPE,
	method: "POST",
	path: "/api/v1/poly/account/algorithms",
	readOnly: false,
	accountFrom: "input",
});

export const polyAccountCancelVenueOrderOperation = defineAccountWriteOperation(
	{
		id: "poly.account.venue-order-cancel.v1",
		summary: "Cancel one venue order on candidate-a while maker is disabled",
		input: z.strictObject({
			billing_account_id: z.string().uuid(),
			order_id: z.string().regex(/^0x[0-9a-f]{64}$/i),
			expected_revision: z.number().int().positive(),
		}),
		output: z.strictObject({ orderId: z.string(), canceled: z.literal(true) }),
		requiredScope: POLY_ACCOUNT_WRITE_SCOPE,
		method: "POST",
		path: "/api/v1/poly/account/venue-open-orders",
		readOnly: false,
		accountFrom: "input",
	},
);

/**
 * The account-write catalog. Discovery, handler binding and terminal-event maps derive from this one array, so adding a write without
 * wiring every surface is a type error.
 */
export const POLY_ACCOUNT_WRITE_OPERATIONS = [
	polyAccountCancelVenueOrderOperation,
	polyAccountWriteCopySetupApplyOperation,
	polyAccountWriteAlgorithmsOperation,
] as const;

export type PolyAccountWriteOperation =
	(typeof POLY_ACCOUNT_WRITE_OPERATIONS)[number];

export type PolyAccountWriteOperationId = PolyAccountWriteOperation["id"];
