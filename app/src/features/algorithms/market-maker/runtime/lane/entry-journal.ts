// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { MakerEntry, MakerEntryScope, WriteMakerEntry } from "@/ports";
import { EVENT_NAMES } from "@/shared/observability/events";
import { hashCanonical } from "../../../contract";
import {
	MARKET_MAKER_PLANNER_DIGEST,
	plannerDigestForPolicy,
} from "../planner-digest";

export function makerEntryScope(
	control: {
		billingAccountId: string;
		environment: string;
		algorithmId: string;
		config: unknown;
		riskStart: Date;
	},
	venue: "live" | "paper",
	plannerDigest?: string,
): MakerEntryScope {
	const { billingAccountId, environment, algorithmId, config, riskStart } =
		control;
	const policyConfig =
		config !== null && typeof config === "object" && "config" in config
			? (config as { config?: unknown }).config
			: config;
	return {
		billingAccountId,
		environment,
		algorithmId,
		configHash: hashCanonical({
			format: "entry/v1",
			config,
			riskStart: riskStart.toISOString(),
			venue,
		}),
		plannerDigest:
			plannerDigest ??
			plannerDigestForPolicy(policyConfig) ??
			MARKET_MAKER_PLANNER_DIGEST,
	};
}

export interface MakerEntryJournalDeps {
	scope: MakerEntryScope;
	revision(): number | undefined;
	/**
	 * task.1791071193 / bug.5242 / bug.5249 (poly-service-pool-statements, Disabled lane): true
	 * when the control runtime's fence last read this account OFF at that exact revision
	 * (ageless: every control change is revision + 1 by compare-and-set, so Off at a revision is
	 * permanent). An armed, unarmed or spent row for a disabled lane records nothing the system
	 * reads, yet costs a transaction per market per scan or per game start on the one-connection
	 * pool, so it is skipped. Absent = never skip.
	 */
	disabled?(revision: number): boolean;
	write: WriteMakerEntry;
	buildSha: string;
}

export function firstSessionId(scope: MakerEntryScope, e: MakerEntry) {
	const { conditionId, revision, armedAtMs, enteredAtMs } = e;
	return hashCanonical({
		...scope,
		conditionId,
		revision,
		armedAtMs,
		enteredAtMs,
	});
}

/** One in-flight write and one desired value per condition. A newer intent
 * supersedes any queued retry. Only the exact committed intent can admit. */
export function createEntryJournal(
	deps: MakerEntryJournalDeps,
	current: () => boolean,
	log: LoggerPort,
) {
	type Change = {
		entry: MakerEntry;
		allowed: () => boolean;
		done: (ok: boolean) => void;
	};
	const pending = new Map<string, Change>();
	const retrying = new Map<string, MakerEntry>();
	const writing = new Map<string, Promise<void>>();
	// bug.5230: "final" = the guarded upsert refused it; its causes do not clear, so no retry.
	async function commit(
		entry: MakerEntry,
		allowed: () => boolean,
	): Promise<boolean | "final"> {
		const id = entry.conditionId;
		const fields = {
			event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
			condition_id: id,
			revision: entry.revision,
			entry_phase: entry.phase,
			build_sha: deps.buildSha,
			armed_at_ms: entry.armedAtMs,
			entered_at_ms: entry.enteredAtMs,
		};
		// bug.5218 — name the failing clause so a refusal says which check fired.
		const invalid = ():
			| "not_live"
			| "revision_changed"
			| "gate_closed"
			| "superseded"
			| null =>
			!current()
				? "not_live"
				: deps.revision() !== entry.revision
					? "revision_changed"
					: !allowed()
						? "gate_closed"
						: pending.get(id)?.entry !== entry
							? "superseded"
							: null;
		const valid = () => invalid() === null;
		for (let attempt = 0; attempt < 2; attempt++) {
			const before = invalid();
			if (before) {
				log.warn(
					{
						...fields,
						phase: "entry_refused",
						stage: "pre_write",
						refusal: before,
					},
					"maker entry no longer current",
				);
				return false;
			}
			try {
				const result = await deps.write(entry, valid);
				if (result === "written" || result === "unchanged") {
					log.info(
						{ ...fields, phase: "entry_persisted", result },
						"maker entry committed",
					);
					return true;
				}
				log.warn(
					{
						...fields,
						phase: "entry_refused",
						// in_write: the writer's own current() failed after the pre-write
						// check passed; sql: the guarded upsert wrote nothing.
						stage: result === "stale" ? "in_write" : "sql",
						refusal:
							result === "stale"
								? (invalid() ?? "changed_in_write")
								: "sql_refused",
					},
					"maker entry no longer current",
				);
				return result === "stale" ? false : "final";
			} catch {
				log.warn(
					{ ...fields, phase: "entry_write_failed", attempt },
					"maker entry write failed",
				);
			}
		}
		return false;
	}
	async function flush(id: string) {
		for (let change = pending.get(id); change; change = pending.get(id)) {
			const { entry, allowed, done } = change;
			const outcome = await commit(entry, allowed);
			const ok = outcome === true;
			if (pending.get(id) !== change) continue;
			pending.delete(id);
			if (
				outcome === false &&
				entry.phase !== "entering" &&
				entry.phase !== "active" &&
				deps.revision() === entry.revision
			)
				retrying.set(id, entry);
			done(ok);
		}
		writing.delete(id);
	}
	function record(entry: MakerEntry, allowed = () => true): Promise<boolean> {
		const id = entry.conditionId;
		retrying.delete(id);
		// Entering and active always write: they follow dispatched orders. Armed, unarmed and
		// spent rows are skipped while the fence reads Off at the entry's own revision: an Off
		// revision admits nothing, and the only reader (`readMakerEntries`) filters on the
		// lane's current enabled revision, so a row at an Off revision is never read (bug.5249).
		if (
			entry.phase !== "entering" &&
			entry.phase !== "active" &&
			deps.disabled?.(entry.revision) === true
		) {
			// A queued older intent for this condition is superseded; its caller sees false.
			const queued = pending.get(id);
			if (queued) {
				pending.delete(id);
				queued.done(false);
			}
			return Promise.resolve(false);
		}
		return new Promise((resolve) => {
			pending.get(id)?.done(false);
			pending.set(id, { entry, allowed, done: resolve });
			if (!writing.has(id)) writing.set(id, flush(id));
		});
	}
	return {
		record,
		retry(now: number) {
			for (const [id, entry] of [...retrying]) {
				if (entry.expiresAtMs <= now || deps.revision() !== entry.revision)
					retrying.delete(id);
				else void record(entry);
			}
		},
		async drain() {
			await Promise.allSettled([...writing.values()]);
		},
	};
}
