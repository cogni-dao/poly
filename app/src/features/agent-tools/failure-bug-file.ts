// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/agent-tools/failure-bug-file`
 * Purpose: `fileFailureBug` — the pure logic behind `core__poly_failure_bug_file` (task.1791071150, hub
 *   `graph-poly-algorithm-evaluation` §Failure bugs). Code re-reads the algorithm failures, matches the
 *   row the model named, builds the label and the evidence, dedupes against the hub, and files at most
 *   one bug. The model only picks the failure and writes a suspected cause.
 * Scope: Logic only. Every effect (the failures read, the work-item list, create and get, the clock, the
 *   terminal event) is an injected port, so a job can call it without a model and a test can run it with
 *   fakes. It holds no principal and no database.
 * Invariants:
 *   - EVIDENCE_FROM_CODE: counts, label and body come from the re-read row, never from model text.
 *   - FLOOR: at least 3 markets, or at least 1,800 seconds in state.
 *   - CLASS_GATE: only `failure` or `unclassified` rows file; a partial or too-large read refuses.
 *   - CLOSED_ITEMS: an open item answers `exists`; a `cancelled` one is never refiled; a `done` one is
 *     refiled only when a re-read from its close time (clamped to the read's 7-day maximum) still meets
 *     the floor; a read error refuses.
 *   - BACKPRESSURE: refuse while 5 `failure-class:` items wait at `needs_triage`.
 *   - READ_BACK: after create, read the item by id; any mismatch (id, status, label, creator) is a failure
 *     that still names the item, so nobody refiles it.
 *   - ONE_TERMINAL_EVENT: exactly one `emit` per call: `created`, `exists`, or the refusal reason.
 *   - NEVER_THROWS: every fault becomes a typed refusal.
 *   - NO_FULL_ACCOUNT_ID: the body names the account by its 8-character alias only.
 * Side-effects: none of its own; IO only through the ports.
 * Links: task.1791071150, https://poly.cognidao.org/knowledge/graph-poly-algorithm-evaluation
 * @public
 */

import {
	POLY_FAILURE_BUG_CAUSE_MAX_CHARS,
	POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION,
	type PolyFailureBugFileRefusal,
	type PolyFailureBugFileToolInput,
	type PolyFailureBugFileToolOutput,
} from "@cogni/poly-graphs";
import type {
	PolyAccountAlgorithmFailuresResponse,
	PolyAlgorithmFailureReasonRow,
} from "@cogni/poly-node-contracts";

/** Evidence floor: at least this many markets, or at least this many seconds in state. */
export const FAILURE_BUG_FLOOR_MARKETS = 3;
export const FAILURE_BUG_FLOOR_SECONDS = 1_800;
/** Refuse when this many failure items already wait at `needs_triage`. */
export const FAILURE_BUG_BACKPRESSURE_LIMIT = 5;
/** Label prefix; the host builds the rest from the matched row. */
export const FAILURE_CLASS_LABEL_PREFIX = "failure-class:";
/** The read's window: 24 hours for a new bug, 7 days at most for a closed item's re-read. */
export const FAILURE_BUG_WINDOW_MS = 24 * 3_600_000;
export const FAILURE_BUG_MAX_WINDOW_MS = 7 * 24 * 3_600_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX_CHARS = 140;
const REASON_LABEL_MAX_CHARS = 80;

export type FailureReadResult =
	| {
			readonly status: "ok";
			readonly data: PolyAccountAlgorithmFailuresResponse;
			/** Size of the read as JSON; over the tool limit is a refusal. */
			readonly bytes: number;
	  }
	| {
			readonly status: "refused";
			readonly reason: Extract<
				PolyFailureBugFileRefusal,
				| "invalid_input"
				| "no_readable_account"
				| "source_unavailable"
				| "read_failed"
				| "read_too_large"
			>;
	  };

/** The slice of a work item this tool reads. */
export type FailureBugItem = {
	readonly id: string;
	readonly status: string;
	readonly revision: number;
	readonly labels: readonly string[];
	readonly title?: string | undefined;
	/** Who the store recorded as the writer, when it can say. */
	readonly creator?: string | null | undefined;
};

export type FailureBugCreate = {
	readonly title: string;
	readonly summary: string;
	readonly labels: readonly string[];
};

/** The one terminal event of a call. */
export type FailureBugTerminal = {
	readonly outcome: "created" | "exists" | "refused";
	/** Set when `outcome` is `refused`. */
	readonly reason?: PolyFailureBugFileRefusal | undefined;
	readonly algorithm: string;
	readonly mode: string;
	/** First 8 characters of the billing account id; never the full id. */
	readonly accountAlias: string;
	readonly label?: string | undefined;
	readonly itemId?: string | undefined;
	readonly durationMs: number;
};

export type FailureBugPorts = {
	readonly now: () => string;
	/** Read `poly.account.algorithm-failures.v1` as the run's subject. */
	readonly readFailures: (query: {
		readonly account: string;
		readonly algorithm: string;
		readonly since: string;
		readonly until: string;
	}) => Promise<FailureReadResult>;
	/** Every item carrying the label, in any status. Throws when the list cannot be read. */
	readonly listByLabel: (label: string) => Promise<readonly FailureBugItem[]>;
	/** Items labelled `failure-class:` waiting at `needs_triage`, counted up to `limit`. Throws on error. */
	readonly countWaiting: (limit: number) => Promise<number>;
	/** When a `done` item closed (ISO), or null when the store cannot say. */
	readonly closedAt: (item: FailureBugItem) => Promise<string | null>;
	/** Create the item. The store forces `needs_triage` and allocates the id. */
	readonly create: (input: FailureBugCreate) => Promise<FailureBugItem>;
	/** Read one item back by id. */
	readonly get: (id: string) => Promise<FailureBugItem | null>;
	/** The actor the write is attributed to; throws when the run has no acting principal. */
	readonly actor: () => string;
	readonly environment: string;
	readonly build: string;
	readonly emit: (event: FailureBugTerminal) => void;
};

/** Any UUID-shaped token, so a full account id never reaches the bug body (NO_FULL_ACCOUNT_ID). */
const UUID_ANYWHERE =
	/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Cut model text down to plain words: no links, headings, mentions or UUIDs, one cap. */
export function sanitizeCause(raw: string): string {
	const plain = raw
		.replace(UUID_ANYWHERE, (id) => `${id.slice(0, 8)}…`)
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<?\b(?:https?|ftp):\/\/[^\s>)]+>?/gi, "")
		.replace(/\bwww\.[^\s>)]+/gi, "")
		.replace(/^\s{0,3}#{1,6}\s*/gm, "")
		.replace(/(^|[^\w])@[\w./-]+/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return plain.slice(0, POLY_FAILURE_BUG_CAUSE_MAX_CHARS).trim();
}

/** `failure-class:<algorithm>:<mode>:<outcome>:<reason or none>`, from the matched row only. */
export function failureClassLabel(
	algorithm: string,
	row: Pick<PolyAlgorithmFailureReasonRow, "mode" | "outcome" | "reason">,
): string {
	const token = (value: string) => value.replace(/\s+/g, "_");
	const reason =
		row.reason === null
			? "none"
			: token(row.reason).slice(0, REASON_LABEL_MAX_CHARS);
	return `${FAILURE_CLASS_LABEL_PREFIX}${token(algorithm)}:${token(row.mode)}:${token(row.outcome)}:${reason}`;
}

export function meetsFailureFloor(
	row: Pick<PolyAlgorithmFailureReasonRow, "markets" | "seconds_in_state">,
): boolean {
	return (
		row.markets >= FAILURE_BUG_FLOOR_MARKETS ||
		row.seconds_in_state >= FAILURE_BUG_FLOOR_SECONDS
	);
}

const isOpen = (status: string) => status !== "done" && status !== "cancelled";

const MESSAGES: Record<PolyFailureBugFileRefusal, string> = {
	invalid_input:
		"The account is not a billing account id. Use an id from `core__poly_account_read` `accounts`. Nothing was filed.",
	no_readable_account:
		"Nothing was readable for this account. It may not have granted you access. Nothing was filed.",
	source_unavailable:
		"The failures read's source did not answer. Nothing was filed. Say so and try again on a later tick.",
	read_failed:
		"The failures read failed inside Poly. Nothing was filed. Say the read failed.",
	read_incomplete:
		"The failures read was partial (the scan hit its cap), so no row can be trusted as complete. Nothing was filed.",
	read_too_large:
		"The failures read is over the size limit. Nothing was filed.",
	row_not_found:
		"No row of that read matches this mode, outcome and reason. Copy them exactly from the read. Nothing was filed.",
	not_a_failure:
		"That row is a hold or acting, not a failure. Nothing was filed.",
	below_floor:
		"That failure is below the evidence floor (fewer than 3 markets and under 1,800 seconds in state). Nothing was filed.",
	backpressure:
		"Five failure bugs already wait at needs_triage. Nothing was filed. Leave the rest to a human.",
	cancelled:
		"A human cancelled the bug for this failure, so it stays closed. Nothing was filed.",
	not_recurring:
		"The bug for this failure is done and the failure has not returned at the evidence floor since it closed. Nothing was filed.",
	dedupe_unavailable:
		"The hub's work items could not be read, so a duplicate cannot be ruled out. Nothing was filed.",
	create_failed: "The bug could not be created. Nothing was filed.",
	readback_mismatch:
		"The bug was created but its read-back differs from what was written. It is named in `item_id`. Do not file it again.",
	run_slot_used: "This run already filed one bug. Nothing more was filed.",
};

export function refusalMessage(reason: PolyFailureBugFileRefusal): string {
	return MESSAGES[reason];
}

const alias = (account: string) => account.slice(0, 8);

/**
 * Whether a tool answer used the run's one bug slot: a created bug, or a `readback_mismatch`, where the create
 * landed but its read-back did not match. Refusals before the write and `exists` answers keep the slot.
 */
export function usesFailureBugRunSlot(result: unknown): boolean {
	const r = result as { outcome?: unknown; reason?: unknown } | null;
	return (
		r?.outcome === "created" ||
		(r?.outcome === "refused" && r.reason === "readback_mismatch")
	);
}

export async function fileFailureBug(
	ports: FailureBugPorts,
	input: PolyFailureBugFileToolInput,
): Promise<PolyFailureBugFileToolOutput> {
	const startedAt = Date.now();
	let label: string | undefined;
	let result: PolyFailureBugFileToolOutput;
	try {
		const run = await attempt(ports, input);
		label = run.label;
		result = run.output;
	} catch {
		// Every expected fault is typed inside `attempt`; this is the backstop.
		result = refuse("read_failed", undefined);
	}
	const emitLabel = result.label ?? label;
	try {
		ports.emit({
			outcome: result.outcome,
			...(result.reason ? { reason: result.reason } : {}),
			algorithm: input.algorithm,
			mode: input.mode,
			accountAlias: alias(input.account),
			...(emitLabel ? { label: emitLabel } : {}),
			...(result.item_id ? { itemId: result.item_id } : {}),
			durationMs: Date.now() - startedAt,
		});
	} catch {
		// A logger fault must not change the answer.
	}
	return result;
}

function refuse(
	reason: PolyFailureBugFileRefusal,
	label: string | undefined,
	item?: FailureBugItem,
): PolyFailureBugFileToolOutput {
	return {
		envelope: POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION,
		outcome: "refused",
		reason,
		message: MESSAGES[reason],
		...(label ? { label } : {}),
		...(item
			? {
					item_id: item.id,
					revision: item.revision,
					work_status: item.status,
					...(item.creator ? { creator: item.creator } : {}),
				}
			: {}),
	};
}

function matchRow(
	data: PolyAccountAlgorithmFailuresResponse,
	input: PolyFailureBugFileToolInput,
): PolyAlgorithmFailureReasonRow | undefined {
	const reason = input.reason ?? null;
	return data.reasons.find(
		(row) =>
			row.mode === input.mode &&
			row.outcome === input.outcome &&
			row.reason === reason,
	);
}

type Checked =
	| {
			readonly ok: true;
			readonly row: PolyAlgorithmFailureReasonRow;
			readonly data: PolyAccountAlgorithmFailuresResponse;
	  }
	| { readonly ok: false; readonly reason: PolyFailureBugFileRefusal };

/** One re-read and every gate on its matched row. */
async function readAndCheck(
	ports: FailureBugPorts,
	input: PolyFailureBugFileToolInput,
	since: string,
	until: string,
): Promise<Checked> {
	let read: FailureReadResult;
	try {
		read = await ports.readFailures({
			account: input.account,
			algorithm: input.algorithm,
			since,
			until,
		});
	} catch {
		return { ok: false, reason: "read_failed" };
	}
	if (read.status !== "ok") return { ok: false, reason: read.reason };
	if (!read.data.complete) return { ok: false, reason: "read_incomplete" };
	const row = matchRow(read.data, input);
	if (!row) return { ok: false, reason: "row_not_found" };
	if (row.class !== "failure" && row.class !== "unclassified") {
		return { ok: false, reason: "not_a_failure" };
	}
	if (!meetsFailureFloor(row)) return { ok: false, reason: "below_floor" };
	return { ok: true, row, data: read.data };
}

async function attempt(
	ports: FailureBugPorts,
	input: PolyFailureBugFileToolInput,
): Promise<{ output: PolyFailureBugFileToolOutput; label?: string }> {
	if (!UUID.test(input.account)) {
		return { output: refuse("invalid_input", undefined) };
	}

	const nowMs = Date.parse(ports.now());
	const until = new Date(nowMs).toISOString();
	const since = new Date(nowMs - FAILURE_BUG_WINDOW_MS).toISOString();

	const checked = await readAndCheck(ports, input, since, until);
	if (!checked.ok) return { output: refuse(checked.reason, undefined) };
	const { row } = checked;
	const label = failureClassLabel(input.algorithm, row);
	const out = (o: PolyFailureBugFileToolOutput) => ({ output: o, label });

	// Dedupe across every status by label.
	let known: readonly FailureBugItem[];
	try {
		known = (await ports.listByLabel(label)).filter((i) =>
			i.labels.includes(label),
		);
	} catch {
		return out(refuse("dedupe_unavailable", label));
	}
	const open = known.find((i) => isOpen(i.status));
	if (open) {
		return out({
			envelope: POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION,
			outcome: "exists",
			message: `An open bug already holds this label (${open.id}, ${open.status}). Nothing was filed.`,
			item_id: open.id,
			revision: open.revision,
			label,
			work_status: open.status,
			...(open.creator ? { creator: open.creator } : {}),
		});
	}
	// A cancelled label stays closed: a human closed it, and a human files it again.
	if (known.some((i) => i.status === "cancelled")) {
		return out(refuse("cancelled", label));
	}

	// Backpressure: do not add to a backlog nobody has triaged.
	try {
		const waiting = await ports.countWaiting(FAILURE_BUG_BACKPRESSURE_LIMIT);
		if (waiting >= FAILURE_BUG_BACKPRESSURE_LIMIT) {
			return out(refuse("backpressure", label));
		}
	} catch {
		return out(refuse("dedupe_unavailable", label));
	}

	// A done item refiles only when the failure is back since it closed.
	const done = known.filter((i) => i.status === "done");
	if (done.length > 0) {
		let closedMs = Number.NaN;
		try {
			const times = await Promise.all(done.map((i) => ports.closedAt(i)));
			closedMs = Math.max(
				...times.map((t) => (t === null ? Number.NaN : Date.parse(t))),
			);
		} catch {
			closedMs = Number.NaN;
		}
		if (!Number.isFinite(closedMs))
			return out(refuse("dedupe_unavailable", label));
		const recheckSince = new Date(
			Math.max(closedMs, nowMs - FAILURE_BUG_MAX_WINDOW_MS),
		).toISOString();
		if (Date.parse(recheckSince) >= nowMs) {
			return out(refuse("not_recurring", label));
		}
		const recheck = await readAndCheck(ports, input, recheckSince, until);
		if (!recheck.ok) {
			// A read fault refuses as itself; a row that is gone or under the floor means the fix held.
			const recurring =
				recheck.reason === "row_not_found" ||
				recheck.reason === "below_floor" ||
				recheck.reason === "not_a_failure";
			return out(refuse(recurring ? "not_recurring" : recheck.reason, label));
		}
	}

	let actor: string;
	try {
		actor = ports.actor();
	} catch {
		return out(refuse("create_failed", label));
	}

	const title =
		`Algorithm failure: ${input.algorithm} ${row.mode}/${row.outcome}/${row.reason ?? "none"}`
			.replace(/\s+/g, " ")
			.slice(0, TITLE_MAX_CHARS);
	const summary = buildSummary({
		ports,
		input,
		row,
		data: checked.data,
		since,
		until,
	});

	let created: FailureBugItem;
	try {
		created = await ports.create({ title, summary, labels: [label] });
	} catch {
		return out(refuse("create_failed", label));
	}

	// Read it back by id; a receipt must not claim a write that did not land.
	let back: FailureBugItem | null = null;
	try {
		back = await ports.get(created.id);
	} catch {
		back = null;
	}
	if (
		back === null ||
		back.id !== created.id ||
		back.status !== "needs_triage" ||
		!back.labels.includes(label) ||
		back.creator !== actor
	) {
		return out(refuse("readback_mismatch", label, back ?? created));
	}

	return out({
		envelope: POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION,
		outcome: "created",
		message: `Filed ${back.id} at needs_triage.`,
		item_id: back.id,
		revision: back.revision,
		label,
		work_status: back.status,
		...(back.creator ? { creator: back.creator } : {}),
	});
}

function buildSummary(args: {
	ports: FailureBugPorts;
	input: PolyFailureBugFileToolInput;
	row: PolyAlgorithmFailureReasonRow;
	data: PolyAccountAlgorithmFailuresResponse;
	since: string;
	until: string;
}): string {
	const { ports, input, row, data, since, until } = args;
	const cause = sanitizeCause(input.cause);
	const samples = row.sample_condition_ids.slice(0, 3);
	const lines = [
		"Evidence (written by the host from a re-read, not by the model)",
		`- Read: poly.account.algorithm-failures.v1, algorithm ${input.algorithm}, account alias ${alias(input.account)}`,
		`- Window: ${since} to ${until} (scanned ${data.scanned_rows} rows, complete)`,
		`- Row: class ${row.class}, mode ${row.mode}, outcome ${row.outcome}, reason ${row.reason ?? "none"}`,
		`- Decisions: ${row.decisions}`,
		`- Markets: ${row.markets} (open now: ${row.open_markets})`,
		`- Time in state: ${Math.round(row.seconds_in_state)} s (closed intervals only)`,
		`- First seen: ${row.first_at}; last seen: ${row.last_at}`,
		`- Sample markets: ${samples.length > 0 ? samples.join(", ") : "none"}`,
		`- Environment: ${ports.environment}; build: ${ports.build}`,
		"",
		"Agent hypothesis (unverified)",
		...(cause.length > 0 ? [`> ${cause}`] : ["> (none given)"]),
	];
	return lines.join("\n");
}
