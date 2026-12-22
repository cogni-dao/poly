// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/agent-tools/failure-bug-file-tool`
 * Purpose: Runner for `core__poly_failure_bug_file` (task.1791071150): binds `fileFailureBug` to the
 *   capability plane's failures read (as the run's subject), the work-item store (written as the node AI),
 *   and the one terminal event.
 * Scope: Wiring only. The logic and its rules live in `./failure-bug-file`; the store, principal and
 *   attribution arrive as arguments (features must not import `@/bootstrap`).
 * Invariants:
 *   - READ_AS_THE_SUBJECT: the re-read goes through `executeAccountRead` with the run's principal, the
 *     same authority as every account read, so a bug cannot name an account the caller cannot read.
 *   - WRITE_AS_THE_ACTOR: the create carries the run's attribution (actor: the node AI; requester: the
 *     run's subject). The store forces `needs_triage` and allocates the id.
 *   - NEVER_THROWS: every fault is a typed refusal.
 * Side-effects: IO (Postgres read; Doltgres work-item list, create, get and history), one log event.
 * Links: task.1791071150, https://poly.cognidao.org/knowledge/graph-poly-algorithm-evaluation
 * @public
 */

import type { Database } from "@cogni/db-client";
import {
	POLY_ACCOUNT_READ_MAX_DATA_BYTES,
	type PolyFailureBugFileToolInput,
	type PolyFailureBugFileToolOutput,
} from "@cogni/poly-graphs";
import { polyAccountReadAlgorithmFailuresOperation } from "@cogni/poly-node-contracts";
import type {
	HistoryEntry,
	WorkItem,
	WorkItemId,
	WorkQuery,
	WriteAttribution,
} from "@cogni/work-items";

import { executeAccountRead } from "@/features/capability-plane";
import {
	EVENT_NAMES,
	logEvent,
	type RequestContext,
} from "@/shared/observability";

import { type AccountReadToolBindings, jsonBytes } from "./account-read-tool";
import {
	FAILURE_CLASS_LABEL_PREFIX,
	type FailureBugItem,
	type FailureBugPorts,
	type FailureReadResult,
	fileFailureBug,
} from "./failure-bug-file";

/** Every status, so a dedupe by label sees closed items too. */
const ALL_STATUSES = [
	"needs_triage",
	"needs_research",
	"needs_design",
	"needs_design_review",
	"needs_implement",
	"needs_implementation_review",
	"needs_validation",
	"needs_merge",
	"needs_closeout",
	"done",
	"blocked",
	"cancelled",
] as const;

/** The slice of the work-item store this tool uses. */
export type FailureBugWorkItems = {
	list(query?: WorkQuery): Promise<{ items: WorkItem[] }>;
	get(id: WorkItemId): Promise<WorkItem | null>;
	create(
		input: {
			type: "bug";
			title: string;
			summary: string;
			labels: string[];
		},
		attribution: WriteAttribution,
	): Promise<WorkItem>;
	history?(id: WorkItemId): Promise<HistoryEntry[]>;
};

export type PolyFailureBugFileToolDeps = {
	/** App-role handle. Never the service handle. */
	readonly db: Database;
	/** The run's subject: the principal every account read authorizes. */
	readonly principalId: string;
	readonly ctx: RequestContext;
	readonly failuresBinding: AccountReadToolBindings["poly.account.algorithm-failures.v1"];
	readonly workItems: FailureBugWorkItems;
	/** The run's write attribution, resolved at call time; throws when the run has no acting principal. */
	readonly attribution: () => WriteAttribution;
	readonly environment: string;
	readonly build: string;
};

const asItem = (item: WorkItem, creator?: string | null): FailureBugItem => ({
	id: String(item.id),
	status: item.status,
	revision: item.revision,
	labels: item.labels,
	title: item.title,
	...(creator !== undefined ? { creator } : {}),
});

/** The first (oldest) version's actor is who filed it. */
async function creatorOf(
	store: FailureBugWorkItems,
	id: WorkItemId,
): Promise<string | null> {
	try {
		const entries = (await store.history?.(id)) ?? [];
		return entries.length > 0
			? (entries[entries.length - 1]?.actor ?? null)
			: null;
	} catch {
		return null;
	}
}

export async function runPolyFailureBugFileTool(
	deps: PolyFailureBugFileToolDeps,
	input: PolyFailureBugFileToolInput,
): Promise<PolyFailureBugFileToolOutput> {
	const store = deps.workItems;
	const ports: FailureBugPorts = {
		now: () => deps.ctx.clock.now(),
		environment: deps.environment,
		build: deps.build,
		actor: () => deps.attribution().actor,

		readFailures: async (query): Promise<FailureReadResult> => {
			const outcome = await executeAccountRead({
				...deps.failuresBinding(),
				operation: polyAccountReadAlgorithmFailuresOperation,
				db: deps.db,
				ctx: deps.ctx,
				principalId: deps.principalId,
				rawInput: {
					billing_account_id: query.account,
					algorithm_id: query.algorithm,
					since: query.since,
					until: query.until,
					limit: 50,
				},
			});
			switch (outcome.status) {
				case "ok": {
					const bytes = jsonBytes(outcome.data);
					return bytes > POLY_ACCOUNT_READ_MAX_DATA_BYTES
						? { status: "refused", reason: "read_too_large" }
						: { status: "ok", data: outcome.data, bytes };
				}
				case "denied":
				case "not_found":
					return { status: "refused", reason: "no_readable_account" };
				case "invalid_input":
					return { status: "refused", reason: "invalid_input" };
				case "unavailable":
					return { status: "refused", reason: "source_unavailable" };
				default:
					return { status: "refused", reason: "read_failed" };
			}
		},

		listByLabel: async (label) => {
			const page = await store.list({
				labels: [label],
				statuses: ALL_STATUSES,
				limit: 50,
			});
			return page.items.map((item) => asItem(item));
		},

		countWaiting: async (limit) => {
			const page = await store.list({
				labelPrefix: FAILURE_CLASS_LABEL_PREFIX,
				statuses: ["needs_triage"],
				limit,
			});
			return page.items.length;
		},

		closedAt: async (item) => {
			try {
				const entries = (await store.history?.(item.id as WorkItemId)) ?? [];
				// Newest first: the latest version that moved the status to done.
				const closing = entries.find(
					(entry) =>
						entry.changed.includes("status") &&
						entry.diff.status?.after === "done",
				);
				return closing?.at ?? null;
			} catch {
				return null;
			}
		},

		create: async (created) => {
			const item = await store.create(
				{
					type: "bug",
					title: created.title,
					summary: created.summary,
					labels: [...created.labels],
				},
				deps.attribution(),
			);
			return asItem(item);
		},

		get: async (id) => {
			const item = await store.get(id as WorkItemId);
			return item ? asItem(item, await creatorOf(store, item.id)) : null;
		},

		emit: (event) =>
			logEvent(deps.ctx.log, EVENT_NAMES.POLY_FAILURE_BUG_FILE_COMPLETE, {
				reqId: deps.ctx.reqId,
				routeId: deps.ctx.routeId,
				...event,
			}),
	};
	return fileFailureBug(ports, input);
}
